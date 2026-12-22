import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, dirname, resolve, relative } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { parse } from "acorn";

const kernel = resolve(import.meta.dirname, "..");
const workspace = resolve(kernel, "../..");
const read = (path: string) => readFileSync(path, "utf8");
const entries = ["resolver", "planner", "shared"].map(name => "module-api/" + name);

function assertAcyclic(graph: Map<string, string[]>) {
  const checked = new Set<string>();
  function visit(file: string, stack: string[]) {
    if (checked.has(file)) return;
    if (stack.includes(file)) assert.fail([...stack.slice(stack.indexOf(file)), file].join(" -> "));
    for (const dependency of graph.get(file) ?? []) visit(dependency, [...stack, file]);
    checked.add(file);
  }
  for (const file of graph.keys()) visit(file, []);
}

function imports(source: string) {
  const names = new Set<string>();
  function visit(node: any) {
    if (node == null || typeof node !== "object") return;
    if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration", "ImportExpression"].includes(node.type) && node.source) {
      assert.equal(typeof node.source.value, "string", "Dynamic imports must use a verifiable module specifier");
      names.add(node.source.value);
    }
    for (const child of Object.values(node)) visit(child);
  }
  visit(parse(source, { ecmaVersion: "latest", sourceType: "module" }));
  return Array.from(names);
}

function checkGraph(root: string, extension: ".ts" | ".js") {
  const graph = new Map<string, string[]>();
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(extension) || file.endsWith(".d.ts")) continue;
    const code = read(join(root, file));
    assert.doesNotMatch(code, /agentloop-(resolver|planner)-default/);
    graph.set(file, imports(extension === ".ts" ? stripTypeScriptTypes(code) : code)
      .map(id => id.startsWith(".") ? relative(root, resolve(root, dirname(file), id)) : id));
  }
  assertAcyclic(graph);
  for (const entry of entries) {
    const visited = new Set([entry + extension]);
    for (const file of visited) {
      if (["zod", "node:util"].includes(file)) continue;
      const deps = graph.get(file);
      assert.ok(deps, entry + " reaches an unapproved external dependency " + file);
      if (!file.startsWith("module-api/")) assert.doesNotMatch(file, /(?:storage|tools|skills|computer)\/|(?:run-service|agent-loop|model-provider|repository|planner|goal-execution)\.(ts|js)$/u);
      for (const dependency of deps) visited.add(dependency);
    }
    assert.ok(!Array.from(visited).some(file => file.startsWith(entry.includes("planner") ? "runtime/resolver-" : "planning/plan-draft")));
  }
}

test("module entries have no transitive host dependencies or import cycles", () => {
  checkGraph(join(kernel, "src"), ".ts");
});

test("kernel never depends on a default implementation", () => {
  assert.doesNotMatch(read(join(kernel, "package.json")), /agentloop-(resolver|planner)-default/);
});

test("workspace package dependencies are acyclic", () => {
  const graph = new Map<string, string[]>();
  for (const folder of ["packages", "apps"]) {
    for (const name of readdirSync(join(workspace, folder))) {
      const manifest = join(workspace, folder, name, "package.json");
      if (!existsSync(manifest)) continue;
      const pkg = JSON.parse(read(manifest));
      graph.set(pkg.name, Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies, ...pkg.devDependencies }));
    }
  }
  assertAcyclic(graph);
});

if (process.env.AGENTLOOP_PACKED_KERNEL) {
  test("packed entry graphs and declarations stay isolated", async () => {
    const root = process.env.AGENTLOOP_PACKED_KERNEL!;
    checkGraph(join(root, "dist"), ".js");
    const manifest = JSON.parse(read(join(root, "package.json")));
    const declarations = new Set<string>();
    for (const entry of entries) {
      const path = manifest.exports["./" + entry];
      assert.ok(Object.keys(await import(pathToFileURL(join(root, path.default)).href)).length);
      declarations.add(join(root, path.types));
    }
    for (const file of declarations) {
      const code = read(file);
      assert.doesNotMatch(code, /\b(TaskSpec|CanonicalRunState|RunService|ModelAdapter|RuntimePersistence)\b/);
      for (const [, id] of code.matchAll(/(?:from\s+|import\()["'](\.[^"']+)["']/g)) {
        declarations.add(resolve(dirname(file), id.replace(/\.[jt]s$/, ".d.ts")));
      }
    }
  });
}
