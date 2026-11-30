import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { copyPackagedNodeModules, prunePackagedPythonRuntime, normalizePackagedNodeVersion, packagedRuntimePythonManifestPath } from "../scripts/package-runtime.mjs";

test("packaged Python pruning removes build artifacts without removing runtime modules", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-packaged-python-prune-"));
  try {
    const sitePackages = join(root, "lib/python3.12/site-packages");
    await mkdir(join(sitePackages, "runtime_module/__pycache__"), { recursive: true });
    await mkdir(join(sitePackages, "runtime_module/tests"), { recursive: true });
    await mkdir(join(sitePackages, "pip-24.0.dist-info"), { recursive: true });
    await mkdir(join(sitePackages, "pip"), { recursive: true });
    await writeFile(join(sitePackages, "runtime_module/__init__.py"), "value = 1\n");
    await writeFile(join(sitePackages, "runtime_module/__pycache__/__init__.cpython-312.pyc"), "bytecode\n");
    await writeFile(join(sitePackages, "runtime_module/tests/test_runtime.py"), "assert True\n");
    await prunePackagedPythonRuntime(root);
    assert.equal((await readFile(join(sitePackages, "runtime_module/__init__.py"), "utf8")).trim(), "value = 1");
    await assert.rejects(() => readFile(join(sitePackages, "runtime_module/__pycache__/__init__.cpython-312.pyc")));
    await assert.rejects(() => readFile(join(sitePackages, "runtime_module/tests/test_runtime.py")));
    await assert.rejects(() => readFile(join(sitePackages, "pip/__init__.py")));
    await assert.rejects(() => readFile(join(sitePackages, "pip-24.0.dist-info/RECORD")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("packaged Local Runtime can invoke Skill-owned Node scripts without host node_modules", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-packaged-node-runtime-"));
  try {
    const modules = await copyPackagedNodeModules({ repositoryRoot: resolve(fileURLToPath(new URL("../../..", import.meta.url))), destinationRoot: root });
    assert.ok(modules.includes("docx"));
    assert.ok(modules.includes("pptxgenjs"));
    assert.ok(modules.includes("mailparser"));
    const probe = join(root, "probe.cjs");
    await writeFile(probe, "require('docx'); require('pptxgenjs'); require('mailparser'); process.stdout.write('runtime-node-ok\\n');\n", "utf8");
    const result = spawnSync(process.execPath, [probe], { encoding: "utf8", env: { ...process.env, NODE_PATH: join(root, "node_modules") } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "runtime-node-ok");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Desktop packaged runtime versions and interpreter paths are stable", () => {
  assert.equal(normalizePackagedNodeVersion("v26.0.0\n"), "26.0.0");
  assert.equal(normalizePackagedNodeVersion("26.0.0"), "26.0.0");
  assert.equal(packagedRuntimePythonManifestPath("darwin"), "runtime-python/bin/python3.12");
  assert.equal(packagedRuntimePythonManifestPath("win32"), "runtime-python/python.exe");
});
