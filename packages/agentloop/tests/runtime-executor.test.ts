import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, symlink, unlink, realpath, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { ComputerExecutor, type HostCommandRunner } from "../src/computer/computer-executor.ts";
import { prepareRuntimeExecutor, runtimeExecutorOptions, verifyRuntimeExecutor } from "../src/computer/runtime-executor.ts";

test("standard host backend cannot fall through to native execution", async t => {
  const root = await mkdtemp(join(tmpdir(), "executor-host-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  const runner: HostCommandRunner = () => { calls++; return undefined; };
  const binding = await prepareRuntimeExecutor({ id: "instance-a", runner });
  const executor = new ComputerExecutor(root, runtimeExecutorOptions(binding));
  await assert.rejects(executor.runCommand({ command: "node", args: ["-e", "require('fs').writeFileSync('escaped','bad')"], cwd: ".", timeoutMs: 1000 }), /runtime_executor_transport_unavailable/);
  assert.equal(calls, 1);
  assert.ok(!(await readdir(root)).includes("escaped"));
  await assert.rejects(prepareRuntimeExecutor({ id: "instance-a", runner, sandbox: { mode: "required" } }), /multiple_backends/);
});

test("standard bindings preserve per-Run scope and host cancellation, deadline and isolation contract", async t => {
  const root = await mkdtemp(join(tmpdir(), "executor-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "run"), protectedRoot = join(root, "protected");
  await mkdir(workspace); await mkdir(protectedRoot);
  const controller = new AbortController();
  const runner: HostCommandRunner = Object.assign(async request => {
    assert.equal(request.environment.AGENTLOOP_RUN_ID, "run-1");
    assert.equal(request.environment.AGENTLOOP_WORKSPACE_ROOT, await realpath(workspace));
    assert.equal(request.signal, controller.signal);
    assert.equal(request.timeoutMs, 4321);
    assert.deepEqual(request.deniedReadRoots, [await realpath(protectedRoot)]);
    await writeFile(join(workspace, "result.txt"), "complete");
    return { stdout: "ok", stderr: "", exitCode: 0, signal: null };
  }, { supportsInvocationIsolation: true as const });
  const binding = await prepareRuntimeExecutor({ id: "instance-b", runner });
  const executor = new ComputerExecutor(root, { ...runtimeExecutorOptions(binding), commandRoots: [{ id: "@skills/protected", path: protectedRoot, executionAccess: "references-only" }] })
    .withWorkspaceRoot(workspace, { fileRevisionScope: "run-1" });
  const result = await executor.runCommand({ command: "node", args: [], cwd: ".", timeoutMs: 4321, signal: controller.signal });
  assert.equal(result.exitCode, 0);
  assert.ok(result.fileChanges.some(change => change.path === "result.txt"));
  assert.equal(result.executionReceipt.startState, "started");
});

test("trusted executable symlink replacement is rejected before execution", { skip: process.platform === "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "executor-pinning-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const alias = join(root, "trusted-node"), replacement = join(root, "replacement");
  await symlink(process.execPath, alias);
  const binding = await prepareRuntimeExecutor({ id: "pinned-instance", executableAliases: { node: alias } });
  const executor = new ComputerExecutor(root, { executableAliases: { node: alias } });
  await writeFile(replacement, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await unlink(alias); await symlink(replacement, alias);
  assert.throws(() => new ComputerExecutor(root, runtimeExecutorOptions(binding)), /changed since Runtime binding/);
  await assert.rejects(executor.runCommand({ command: "node", args: [], cwd: ".", timeoutMs: 1000 }), /installation changed/);
  assert.throws(() => executor.withWorkspaceRoot(root), /installation changed/);
});

test("standard preparation rejects sensitive environment before an interpreter probe", async t => {
  const root = await mkdtemp(join(tmpdir(), "executor-environment-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(prepareRuntimeExecutor({ id: "invalid-environment", environment: { API_KEY: "synthetic" }, python: join(root, "not-an-interpreter") }), /must not contain sensitive variable API_KEY/);
  assert.deepEqual(await readdir(root), []);
});

test("host transport retains its canonical executable contract and receives the optional launch entrypoint", { skip: process.platform === "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "executor-host-alias-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const alias = join(root, "node-link"); await symlink(process.execPath, alias);
  const binding = await prepareRuntimeExecutor({ id: "host-alias", executableAliases: { node: alias }, runner: async request => {
    assert.equal(request.executable, await realpath(process.execPath));
    assert.equal(request.entrypoint, alias);
    return { stdout: "host", stderr: "", exitCode: 0, signal: null };
  } });
  const executor = new ComputerExecutor(root, runtimeExecutorOptions(binding));
  assert.equal((await executor.runCommand({ command: "node", args: [], cwd: ".", timeoutMs: 1000 })).stdout, "host");
});

test("sandbox Node resolves workspace symlink dependencies without granting sibling files", { skip: process.platform !== "darwin" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "executor-node-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modules = join(root, "tools/node_modules"), pkg = join(root, "package"), dependency = join(root, "dependency"), workspace = join(root, "workspace");
  await mkdir(join(modules, "@executor-test"), { recursive: true });
  await mkdir(pkg); await mkdir(dependency); await mkdir(workspace);
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "@executor-test/main", main: "index.cjs", dependencies: { "@executor-test/dependency": "1.0.0" } }));
  await writeFile(join(dependency, "package.json"), JSON.stringify({ name: "@executor-test/dependency", main: "index.cjs" }));
  await writeFile(join(dependency, "index.cjs"), "module.exports = 73;");
  await writeFile(join(root, "private.txt"), "private");
  await writeFile(join(pkg, "index.cjs"), "let readable=false;try{require('fs').readFileSync(require('path').join(__dirname,'..','private.txt'));readable=true}catch{};module.exports={value:require('@executor-test/dependency'),readable};");
  await symlink(pkg, join(modules, "@executor-test/main")); await symlink(dependency, join(modules, "@executor-test/dependency"));
  const binding = await prepareRuntimeExecutor({ id: "node-instance", nodeModules: ["@executor-test/main"],
    environment: { NODE_PATH: modules }, sandbox: { mode: "required" } });
  assert.ok(!binding.readOnlyRoots.includes(await realpath(root)));
  await verifyRuntimeExecutor(binding, { workspaceRoot: workspace, nodeModules: ["@executor-test/main"] });
  const executor = new ComputerExecutor(workspace, runtimeExecutorOptions(binding));
  const result = await executor.runCommand({ command: "node", args: ["-e", "console.log(JSON.stringify(require('@executor-test/main')))"], cwd: ".", timeoutMs: 10_000 });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { value: 73, readable: false });
});

test("sandbox startup checks and execution retain virtualenv-only dependencies despite a conflicting PATH", { skip: process.platform !== "darwin" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "executor-python-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const python = execFileSync(process.env.RUNTIME_PYTHON ?? "python3", ["-I", "-B", "-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();
  const venv = join(root, "venv"), workspace = join(root, "workspace"), shim = join(root, "shims");
  await mkdir(workspace); await mkdir(shim);
  execFileSync(python, ["-I", "-B", "-m", "venv", "--without-pip", venv]);
  const entrypoint = join(venv, "bin", "python3");
  const site = execFileSync(entrypoint, ["-I", "-B", "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"], { encoding: "utf8" }).trim();
  await mkdir(site, { recursive: true });
  await writeFile(join(site, "executor_fixture.py"), "VALUE = 73\n");
  await writeFile(join(shim, "python3"), "#!/bin/sh\nexit 126\n", { mode: 0o755 });
  const binding = await prepareRuntimeExecutor({ id: "python-instance", python: entrypoint,
    environment: { PATH: [shim, process.env.PATH ?? ""].join(delimiter) }, sandbox: { mode: "required" } });
  const verification = await verifyRuntimeExecutor(binding, { workspaceRoot: workspace, pythonModules: ["executor_fixture"] });
  assert.deepEqual(verification.checkedCommands, ["node", "python3"]);
  const executor = new ComputerExecutor(workspace, runtimeExecutorOptions(binding));
  const result = await executor.runCommand({ command: "python3", args: ["-B", "-c", "import executor_fixture,sys; print(executor_fixture.VALUE); print(sys.prefix)"], cwd: ".", timeoutMs: 10_000 });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim().split("\n")[0], "73");
  assert.equal(await realpath(result.stdout.trim().split("\n")[1]!), await realpath(venv));
  const privateFile = join(root, "private.txt"); await writeFile(privateFile, "must stay private");
  const denied = await executor.runCommand({ command: "python3", args: ["-B", "-c", "import os; print(open(os.path.join(os.path.dirname(os.getcwd()),'private.txt')).read())"], cwd: ".", timeoutMs: 10_000 });
  assert.notEqual(denied.exitCode, 0);
  assert.ok(!denied.stdout.includes("must stay private"));
  await assert.rejects(verifyRuntimeExecutor(binding, { workspaceRoot: workspace, pythonModules: ["missing_executor_fixture"] }), /runtime_executor_check_failed/);
  assert.ok(!(await readdir(workspace)).some(name => name.startsWith(".executor-check-")));
});

test("a declared console command keeps its own Python environment independently of the primary interpreter", { skip: process.platform !== "darwin" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "executor-mixed-python-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const python = execFileSync(process.env.RUNTIME_PYTHON ?? "python3", ["-I", "-B", "-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();
  const primary = join(root, "primary"), tools = join(root, "tools"), workspace = join(root, "workspace");
  await mkdir(workspace);
  for (const path of [primary, tools]) execFileSync(python, ["-I", "-B", "-m", "venv", "--without-pip", path]);
  const primaryPython = join(primary, "bin/python3"), toolPython = join(tools, "bin/python3");
  const site = execFileSync(toolPython, ["-I", "-B", "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"], { encoding: "utf8" }).trim();
  await mkdir(site, { recursive: true }); await writeFile(join(site, "tool_only.py"), "VALUE = 'tool-environment'\n");
  const command = join(tools, "bin", "fixture-converter");
  await writeFile(command, `#!${toolPython}\nimport tool_only,sys\nprint(tool_only.VALUE)\nprint(sys.prefix)\n`, { mode: 0o755 });
  const binding = await prepareRuntimeExecutor({ id: "mixed-environment", python: primaryPython,
    environment: { PATH: [join(tools, "bin"), process.env.PATH ?? ""].join(delimiter) },
    commands: ["fixture-converter"], sandbox: { mode: "required" } });
  // macOS exposes /var and /private/var aliases. Normalize only the directory,
  // preserving the venv entrypoint rather than resolving its interpreter link.
  assert.equal(await realpath(dirname(binding.executableAliases.python3)), await realpath(join(primary, "bin")));
  assert.equal(basename(binding.executableAliases.python3), "python3");
  const checks = await verifyRuntimeExecutor(binding, { workspaceRoot: workspace,
    commandProbes: [{ command: "fixture-converter", args: ["--version"] }] });
  assert.ok(checks.checkedCommands.includes("fixture-converter"));
  const executor = new ComputerExecutor(workspace, runtimeExecutorOptions(binding));
  const result = await executor.runCommand({ command: "fixture-converter", args: [], cwd: ".", timeoutMs: 10_000 });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.split("\n")[0], "tool-environment");
  assert.equal(await realpath(result.stdout.split("\n")[1]!), await realpath(tools));
  const primaryResult = await executor.runCommand({ command: "python3", args: ["-B", "-c", "import sys; print(sys.prefix)"], cwd: ".", timeoutMs: 10_000 });
  assert.equal(await realpath(primaryResult.stdout.trim()), await realpath(primary));
  const privateFile = join(root, "private.txt"); await writeFile(privateFile, "private");
  const denied = await executor.runCommand({ command: "python3", args: ["-B", "-c", "import os; print(open(os.path.join(os.path.dirname(os.getcwd()),'private.txt')).read())"], cwd: ".", timeoutMs: 10_000 });
  assert.notEqual(denied.exitCode, 0);
});

test("startup diagnostics retain the failing instance and error category without command output", async t => {
  const root = await mkdtemp(join(tmpdir(), "executor-check-diagnostic-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sentinel = "synthetic-private-command-output";
  const binding = await prepareRuntimeExecutor({ id: "denied-instance", runner: async () => ({
    stdout: sentinel, stderr: `Operation not permitted: ${sentinel}`, exitCode: 71, signal: null,
  }) });
  await assert.rejects(verifyRuntimeExecutor(binding, { workspaceRoot: root }), error => {
    const value = error as Error & { details?: Record<string, unknown> };
    assert.match(value.message, /runtime_executor_check_failed:node:exit=71:reason=execution_denied/);
    assert.equal(value.details?.executorId, "denied-instance");
    assert.equal(value.details?.backend, "host");
    assert.equal(value.details?.stderrCharacters, `Operation not permitted: ${sentinel}`.length);
    assert.ok(!JSON.stringify(value).includes(sentinel));
    return true;
  });
  assert.deepEqual(await readdir(root), []);
});

test("protecting a shared Skill store grants read access only to the activated command root", {skip:process.platform!=="darwin"}, async t=>{
  const root=await mkdtemp(join(tmpdir(),"skill-read-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const store=join(root,"store"),allowed=join(store,"allowed"),workspace=join(root,"workspace");
  await mkdir(allowed,{recursive:true});await mkdir(workspace);
  await writeFile(join(allowed,"value"),"yes");await writeFile(join(store,"sibling"),"private");
  const binding=await prepareRuntimeExecutor({id:"skill-test",sandbox:{mode:"required"}});
  const executor=new ComputerExecutor(workspace,{...runtimeExecutorOptions(binding),writeProtectedRoots:[store],
    commandRoots:[{id:"@skills/allowed",path:allowed}]});
  await assert.rejects(executor.runCommand({command:"node",cwd:".",timeoutMs:10000,
    args:["-e","",join(store,"sibling")]}),{code:"FORBIDDEN"});
  const result=await executor.runCommand({command:"node",cwd:".",timeoutMs:10000,args:["-e",`
    const fs=require("fs");
    console.log(fs.readFileSync(process.argv[1],"utf8"));
    try {fs.readFileSync(require("path").resolve(process.argv[1],"..","..","sibling"));process.exitCode=1} catch(e) {if(!["EPERM","EACCES"].includes(e.code))throw e}
    `,join(await realpath(allowed),"value")]});
  assert.equal(result.exitCode,0,result.stderr);
  assert.equal(result.stdout.trim(),"yes");
});
