import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializeExternalModule, verifyExternalModule } from "../src/platform/module-package.ts";
test("external modules pin the complete reviewed inventory, reject state, and detect dependency drift", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-module-package-"));
  try {
    const sourceRoot = join(root, "source"); await mkdir(sourceRoot); await writeFile(join(sourceRoot, "dependency.mjs"), "export const value = 'fixture';");
    const pkg = await materializeExternalModule({ sourceRoot, destination: join(root, "release"), files: ["dependency.mjs"], entry: { path: "module.mjs", content: "import './dependency.mjs'; export default {};" } });
    assert.equal(await verifyExternalModule(pkg.inventoryPath, pkg.inventorySha256), pkg.entryPath);
    await writeFile(join(root, "release", "dependency.mjs"), "changed");
    await assert.rejects(verifyExternalModule(pkg.inventoryPath, pkg.inventorySha256), /module_file_integrity_mismatch/);
    await assert.rejects(materializeExternalModule({ sourceRoot, destination: join(root, "unsafe"), files: ["config/credentials.json"], entry: { path: "module.mjs", content: "" } }), /private_state_not_package_source/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Release model policy allows credential rotation and rejects semantic/endpoint drift", async () => {
  const { modelPolicyFingerprint } = await import("../src/platform/release-policy.ts");
  const original = { defaultModelKey: "one", providers: { p: { baseUrl: "https://fixture.example.test", apiKey: "synthetic-old" } }, models: { one: { providerKey: "p", providerModel: "one" } } };
  assert.equal(modelPolicyFingerprint(original), modelPolicyFingerprint({ ...original, providers: { p: { ...original.providers.p, apiKey: "synthetic-rotated" } } }));
  assert.notEqual(modelPolicyFingerprint(original), modelPolicyFingerprint({ ...original, models: { one: { providerKey: "p", providerModel: "changed" } } }));
});
