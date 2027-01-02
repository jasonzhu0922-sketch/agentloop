import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, open, realpath, rm, stat } from "node:fs/promises";
import { constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { ComputerExecutor, buildCommandEnvironment, validateCommandEnvironment, type ComputerExecutorOptions, type HostCommandRunner } from "./computer-executor.ts";
import type { CommandSandboxPolicy } from "./command-sandbox.ts";
import { AppError } from "../shared/errors.ts";

const execute = promisify(execFile);
type Backend = { readonly kind: "sandbox"; readonly policy: CommandSandboxPolicy }
  | { readonly kind: "host"; readonly runner: HostCommandRunner }
  | { readonly kind: "native" };

/** Host-owned installation and transport binding. Never a task authorization. */
export interface RuntimeExecutorConfiguration {
  readonly schema: "agentloop.runtimeExecutor/v1";
  readonly id: string;
  readonly backend: Backend;
  readonly executableAliases: Readonly<Record<string, string>>;
  readonly executableTargets: Readonly<Record<string, string>>;
  readonly environment: Readonly<Record<string, string>>;
  readonly readOnlyRoots: readonly string[];
}
export interface RuntimeExecutorVerification {
  readonly executorId: string;
  readonly checkedAt: number;
  readonly backend: Backend["kind"];
  readonly checkedCommands: readonly string[];
  /** Report only values produced by the bound backend. Driver availability grants no database access. */
  readonly nodeVersion?: string;
  readonly pythonVersion?: string;
  readonly databaseDrivers?: readonly string[];
  readonly pythonModules: readonly string[];
  readonly nodeModules: readonly string[];
}

/** Preserve legacy options only when there is no explicit standard binding. */
export function runtimeExecutorOptions(configuration: RuntimeExecutorConfiguration): ComputerExecutorOptions {
  if (configuration.schema !== "agentloop.runtimeExecutor/v1" || !configuration.id?.trim()) throw new TypeError("runtime_executor_binding_invalid");
  const backend = configuration.backend;
  if (!["sandbox", "host", "native"].includes(backend?.kind)) throw new TypeError("runtime_executor_backend_invalid");
  if (backend.kind === "sandbox" && backend.policy?.mode !== "required") throw new TypeError("runtime_executor_sandbox_required");
  let runner: HostCommandRunner | undefined;
  if (backend.kind === "host") {
    if (typeof backend.runner !== "function") throw new TypeError("runtime_executor_transport_required");
    runner = request => {
      const accepted = backend.runner({ ...request, entrypoint: configuration.executableAliases[request.command] ?? request.executable });
      if (accepted === undefined) throw new AppError("TOOL_POLICY_DENIED", "runtime_executor_transport_unavailable", 503);
      return accepted;
    };
    if (backend.runner.supportsInvocationIsolation) Object.defineProperty(runner, "supportsInvocationIsolation", { value: true });
  }
  return { executableAliases: configuration.executableAliases, executableTargets: configuration.executableTargets, commandEnvironment: configuration.environment,
    readOnlyRoots: configuration.readOnlyRoots,
    ...(backend.kind === "sandbox" ? { commandSandbox: backend.policy } : {}),
    ...(runner ? { commandRunner: runner } : {}) };
}

async function executablePath(command: string, environment: Readonly<Record<string, string>>): Promise<string> {
  const extensions = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  const candidates = isAbsolute(command) ? [command] : (environment.PATH ?? process.env.PATH ?? "").split(delimiter)
    .filter(isAbsolute).flatMap(root => extensions.map(extension => join(root, command + (command.toLowerCase().endsWith(extension.toLowerCase()) ? "" : extension))));
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); if ((await stat(candidate)).isFile()) return resolve(candidate); } catch { /* Try the next declared search root. */ }
  }
  throw new Error(`runtime_executor_executable_unavailable:${command}`);
}

async function installationRoots(paths: readonly string[]): Promise<string[]> {
  const roots = await Promise.all(paths.map(path => realpath(path)));
  for (const path of roots) if (dirname(path) === path || path === homedir()) throw new Error("runtime_executor_tool_root_invalid");
  const unique = [...new Set(roots)];
  return unique.filter(path => !unique.some(parent => parent !== path && path.startsWith(`${parent}${sep}`)));
}

type PythonInstallation = { executable: string; roots: string[] };
async function pythonInstallation(executable: string, environment: Readonly<Record<string, string>>): Promise<PythonInstallation> {
  // sys.executable removes shell shims but retains a virtualenv entrypoint.
  const { stdout } = await execute(executable, ["-I", "-B", "-c",
    "import json,sys,sysconfig,os; print(json.dumps({'executable':sys.executable,'roots':list(dict.fromkeys([sys.prefix,sys.base_prefix]+[p for p in sysconfig.get_paths().values() if os.path.isdir(p)]))}))"],
  { env: buildCommandEnvironment(environment), timeout: 10_000, maxBuffer: 64 * 1024 });
  const probe = JSON.parse(stdout);
  if (!isAbsolute(probe.executable) || !Array.isArray(probe.roots) || probe.roots.some(path => typeof path !== "string" || !isAbsolute(path))) throw new Error("runtime_executor_python_probe_invalid");
  return probe;
}

/** Read only the bounded OS interpreter header of a host-declared executable. */
async function scriptInterpreter(path: string, environment: Readonly<Record<string, string>>): Promise<string | undefined> {
  const file = await open(path, "r");
  let header: string;
  try {
    const buffer = Buffer.alloc(4096), { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (buffer[0] !== 35 || buffer[1] !== 33) return undefined;
    const end = buffer.subarray(0, bytesRead).indexOf(10);
    if (end < 0 && bytesRead === buffer.length) return undefined;
    header = buffer.subarray(2, end < 0 ? bytesRead : end).toString("utf8").trim();
  } finally { await file.close(); }
  const [interpreter, ...arguments_] = header.split(/\s+/);
  if (!isAbsolute(interpreter)) return undefined;
  if (/[/\\]env(?:\.exe)?$/i.test(interpreter)) {
    // Support the ordinary env command and unquoted `env -S command args`
    // forms. Other headers remain subject to the actual startup probe.
    if (arguments_[0] === "-S") arguments_.shift();
    if (!/^[A-Za-z0-9._+-]+$/.test(arguments_[0] ?? "")) return interpreter;
    return executablePath(arguments_[0], environment);
  }
  return executablePath(interpreter, environment);
}

/** Follow package dependency ownership, including workspace symlinks, without granting the repository root. */
function nodeInstallations(modules: readonly string[], extraPaths: readonly string[]) {
  const paths = new Set<string>(extraPaths), roots = new Set<string>(), visited = new Set<string>();
  const visit = (name: string, loader: NodeJS.Require, required: boolean) => {
    let entry: string;
    try { entry = loader.resolve(name); }
    catch {
      try { entry = loader.resolve(name, { paths: [...extraPaths] }); }
      catch (error) { if (required) throw error; return; }
    }
    if (!isAbsolute(entry)) return;
    const canonicalEntry = realpathSync(entry);
    const installation = [...(loader.resolve.paths(name) ?? []), ...extraPaths].find(path => {
      if (!existsSync(join(path, name))) return false;
      const root = realpathSync(join(path, name));
      return canonicalEntry.startsWith(`${root}${sep}`);
    });
    let root = installation ? realpathSync(join(installation, name)) : dirname(canonicalEntry);
    while (!existsSync(join(root, "package.json"))) {
      const parent = dirname(root);
      if (parent === root) throw new Error(`runtime_executor_node_package_invalid:${name}`);
      root = parent;
    }
    root = realpathSync(root);
    if (visited.has(root)) return;
    visited.add(root); roots.add(root);
    if (required && installation) paths.add(installation);
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies };
    const child = createRequire(join(root, "package.json"));
    for (const dependency of Object.keys(dependencies)) visit(dependency, child, false);
  };
  const loader = createRequire(import.meta.url);
  for (const module of modules) visit(module, loader, true);
  return { paths: [...paths], roots: [...roots] };
}

/** Resolve host tools before sandboxing; verify them through the actual backend afterwards. */
export async function prepareRuntimeExecutor(input: {
  readonly id: string;
  readonly environment?: Readonly<Record<string, string>>;
  readonly executableAliases?: Readonly<Record<string, string>>;
  readonly python?: string;
  readonly commands?: readonly string[];
  readonly nodeModules?: readonly string[];
  readonly readOnlyRoots?: readonly string[];
  readonly sandbox?: CommandSandboxPolicy;
  readonly runner?: HostCommandRunner;
}): Promise<RuntimeExecutorConfiguration> {
  if (input.runner && input.sandbox) throw new TypeError("runtime_executor_multiple_backends");
  const environment = { ...validateCommandEnvironment(input.environment ?? {}) };
  const aliases: Record<string, string> = { node: process.execPath, ...input.executableAliases };
  const roots = [...(input.readOnlyRoots ?? []), ...(input.sandbox?.readOnlyRoots ?? [])];
  const node = nodeInstallations(input.nodeModules ?? [], (environment.NODE_PATH ?? "").split(delimiter).filter(isAbsolute));
  if (node.paths.length) environment.NODE_PATH = node.paths.join(delimiter);
  roots.push(...node.paths, ...node.roots);
  for (const command of input.commands ?? []) aliases[command] ??= await executablePath(command, environment);
  const pythonInstallations = new Map<string, Promise<PythonInstallation>>();
  const inspectPython = (entrypoint: string) => {
    if (!pythonInstallations.has(entrypoint)) pythonInstallations.set(entrypoint, pythonInstallation(entrypoint, environment));
    return pythonInstallations.get(entrypoint)!;
  };
  const python = input.python ?? aliases.python3 ?? environment.RUNTIME_PYTHON;
  if (python !== undefined && !input.runner) {
    const selected = await executablePath(python, environment);
    const probe = await inspectPython(selected);
    aliases.python3 = probe.executable;
    aliases.python ??= probe.executable;
    environment.RUNTIME_PYTHON = probe.executable;
    roots.push(...probe.roots);
  }
  if (!input.runner) for (const path of new Set(Object.values(aliases))) {
    // Command availability and its installation are independent of the main
    // Python binding. A console script may belong to another trusted venv.
    roots.push(path);
    const interpreter = await scriptInterpreter(path, environment);
    if (!interpreter) continue;
    roots.push(interpreter);
    if (/[/\\]python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(interpreter)) {
      const installation = await inspectPython(interpreter);
      roots.push(installation.executable, ...installation.roots);
    }
  }
  const readOnlyRoots = await installationRoots(roots);
  const targets = Object.fromEntries(await Promise.all(Object.entries(aliases).map(async ([name, path]) => [name, await realpath(path)])));
  const configuration: RuntimeExecutorConfiguration = Object.freeze({ schema: "agentloop.runtimeExecutor/v1", id: input.id,
    backend: Object.freeze(input.runner ? { kind: "host" as const, runner: input.runner } : input.sandbox
      ? { kind: "sandbox" as const, policy: Object.freeze({ ...input.sandbox, readOnlyRoots }) } : { kind: "native" as const }),
    executableAliases: Object.freeze(aliases), executableTargets: Object.freeze(targets), environment: Object.freeze(environment), readOnlyRoots: Object.freeze(readOnlyRoots) });
  runtimeExecutorOptions(configuration);
  return configuration;
}

/** Capability checks share the command path, environment and isolation used by Runs. */
export async function verifyRuntimeExecutor(configuration: RuntimeExecutorConfiguration, input: {
  readonly workspaceRoot: string;
  readonly pythonModules?: readonly string[];
  readonly nodeModules?: readonly string[];
  readonly commandProbes?: readonly { readonly command: string; readonly args: readonly string[] }[];
}): Promise<RuntimeExecutorVerification> {
  const pythonModules = [...(input.pythonModules ?? [])], nodeModules = [...(input.nodeModules ?? [])];
  if (pythonModules.some(name => !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name)) || nodeModules.some(name => !/^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(name))) throw new TypeError("runtime_executor_module_name_invalid");
  const root = await mkdtemp(join(input.workspaceRoot, ".executor-check-"));
  const checkedCommands: string[] = [];
  try {
    const executor = new ComputerExecutor(root, runtimeExecutorOptions(configuration));
    const probes = [{ command: "node", args: ["-e",
      "for(const name of JSON.parse(process.argv[1])) require(name); console.log('agentloop.node='+process.versions.node)", JSON.stringify(nodeModules)] }];
    const pythonProbe = {command:"python3", args:["-B","-c", [
      "import importlib,json,sys,sqlite3",
      "for name in json.loads(sys.argv[1]): importlib.import_module(name)",
      "db=sqlite3.connect(':memory:')",
      "if db.execute('SELECT 1').fetchone() != (1,): raise RuntimeError('sqlite_probe_failed')",
      "db.close()",
      "print('agentloop.python='+'.'.join(map(str,sys.version_info[:3])))",
    ].join("\n"),JSON.stringify(pythonModules)]};
    if (configuration.executableAliases.python3 || pythonModules.length) probes.push(pythonProbe);
    let nodeVersion:string|undefined, pythonVersion:string|undefined;
    const databaseDrivers:string[]=[];
    const builtinCount = probes.length;
    probes.push(...(input.commandProbes ?? []).map(probe => ({ command: probe.command, args: [...probe.args] })));
    for (const [probeIndex,probe] of probes.entries()) {
      const result = await executor.runCommand({ ...probe, cwd: ".", timeoutMs: 15_000 });
      if (result.exitCode !== 0 || result.timedOut) {
        const reason = result.timedOut ? "timeout" : /Operation not permitted|Permission denied/i.test(result.stderr) ? "execution_denied" : "command_failed";
        throw new AppError("TOOL_EXECUTION_ERROR", `runtime_executor_check_failed:${probe.command}:exit=${result.exitCode}:reason=${reason}`, 503, {
          schema: "agentloop.runtimeExecutorCheckFailure/v1", executorId: configuration.id, backend: configuration.backend.kind,
          ...(probeIndex >= builtinCount ? { commandProbeIndex: probeIndex - builtinCount } : {}), command: probe.command, exitCode: result.exitCode, signal: result.signal, timedOut: result.timedOut === true, reason,
          stderrCharacters: result.stderr.length, stderrSha256: createHash("sha256").update(result.stderr).digest("hex"),
        });
      }
      if (probe===probes[0]) nodeVersion=/^agentloop\.node=(\d+\.\d+\.\d+)$/.exec(result.stdout.trimEnd().split(/\r?\n/).at(-1) ?? "")?.[1];
      if (probe===pythonProbe) {
        pythonVersion=/^agentloop\.python=(\d+\.\d+\.\d+)$/.exec(result.stdout.trimEnd().split(/\r?\n/).at(-1) ?? "")?.[1];
        if (pythonVersion) databaseDrivers.push("sqlite3",...pythonModules.filter(name=>name==="psycopg" || name==="pymysql"));
      }
      checkedCommands.push(probe.command);
    }
    return { executorId: configuration.id, checkedAt: Date.now(), backend: configuration.backend.kind, checkedCommands, pythonModules, nodeModules,
      nodeVersion, pythonVersion, databaseDrivers };
  } finally { await rm(root, { recursive: true, force: true }); }
}
