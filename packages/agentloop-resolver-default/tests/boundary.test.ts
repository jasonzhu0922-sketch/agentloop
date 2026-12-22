import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, relative } from "node:path";

const root = resolve(import.meta.dirname, "..");
test("default Resolver depends only on its public contract", () => {
  const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  assert.deepEqual(manifest.peerDependencies, { "@zhujun/agentloop": manifest.version });
  assert.deepEqual(Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies }), []);
  for (const dir of ["src", ...(process.env.AGENTLOOP_PACKED_RESOLVER ? [process.env.AGENTLOOP_PACKED_RESOLVER + "/dist"] : [])]) {
    const folder = resolve(root, dir);
    for (const file of readdirSync(folder, { recursive: true, encoding: "utf8" })) {
      if (!/\.[jt]s$/.test(file)) continue;
      const path = resolve(folder, file);
      const source = readFileSync(path, "utf8");
      for (const [, fileName] of source.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["']([^"']+)["']/g)) {
        if (fileName.startsWith(".")) assert.ok(!relative(folder, resolve(path, "..", fileName)).startsWith(".."));
        else assert.match(fileName, /^@zhujun\/agentloop\/module-api\/(resolver|shared)$/);
      }
      assert.doesNotMatch(source, /\b(?:import|require)\s*\((?!["'])/);
    }
  }
});
