import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, realpath, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentContractError, canonicalJson, materializeExternalModule, verifyExternalModule } from "@zhujun/agentloop-agent";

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

test("inventory confines sources, generated files and the entry and rejects extra files and links", async t => {
  const root = await mkdtemp(join(tmpdir(), "module-integrity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = { sourceRoot: root, destination: join(root, "release"), files: [] as string[],
    entry: { path: "module.mjs", content: "export default {};" } };
  await writeFile(join(root, "source"), "ok");
  await symlink("source", join(root, "alias"));
  await assert.rejects(materializeExternalModule({ ...input, destination: join(root, "link"), files: ["alias"] }), /module_source_symlink_denied/);
  for (const [i, path] of ["../escape", "/absolute", "a/../escape", "config/private", ".env.local"].entries()) {
    await assert.rejects(materializeExternalModule({ ...input, destination: join(root, String(i)),
      entry: { path, content: "" } }), /invalid_module_path|private_state_not_package_source/);
  }
  await assert.rejects(materializeExternalModule({ ...input, destination: join(root, "dup"), files: ["module.mjs"] }), /duplicate_module_file/);
  await assert.rejects(materializeExternalModule({ ...input, destination: join(root, "private"),
    generatedFiles: [{ path: "secrets.json", content: "" }] }), /private_state_not_package_source/);
  const pkg = await materializeExternalModule(input);
  await assert.rejects(materializeExternalModule(input), /EEXIST/);
  const verify = () => verifyExternalModule(pkg.inventoryPath, pkg.inventorySha256);
  await assert.rejects(verifyExternalModule(pkg.inventoryPath, "bad"), /module_inventory_mismatch/);
  const extra = join(input.destination, "extra.mjs");
  await writeFile(extra, "extra");
  await assert.rejects(verify(), /unverified_module_file/);
  await rm(extra);
  await symlink(pkg.entryPath, extra);
  await assert.rejects(verify(), /unverified_module_file/);
});

test("v1 inventory preserves canonical bytes and rejects malformed inventories even with a matching digest", async t => {
  const root = await mkdtemp(join(tmpdir(), "module-v1-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inventory = join(root, "module-inventory.json");
  const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");
  const file = { sha256: hash(""), path: "module.mjs" };
  const doc = { schema: "agentloop.moduleInventory/v1", files: [file], entry: file.path };
  const legacy = JSON.stringify({ entry: file.path, files: [{ path: file.path, sha256: file.sha256 }], schema: doc.schema });
  assert.equal(canonicalJson(doc), legacy);
  await writeFile(join(root, file.path), "");
  await writeFile(inventory, legacy);
  assert.equal(await verifyExternalModule(inventory, hash(legacy)), await realpath(join(root, file.path)));
  for (const raw of ["{", "null", JSON.stringify({ ...doc, entry: "missing" }),
    JSON.stringify({ ...doc, files: [file, file] }), JSON.stringify({ ...doc, files: [null] })]) {
    await writeFile(inventory, raw);
    await assert.rejects(verifyExternalModule(inventory, hash(raw)),
      error => error instanceof AgentContractError && error.code === "invalid_module_inventory" && error.statusCode === 503);
  }
});
