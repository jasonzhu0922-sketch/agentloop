// Run at the repository root with Node 26 and ripgrep. Prints a TSV to stdout.
const fs = require("node:fs");
const { execSync } = require("node:child_process");
const { stripTypeScriptTypes } = require("node:module");
const acorn = require("acorn");

const paths = execSync(
  "rg --files --no-ignore packages/*/src apps/*/src apps/*/agents/*/src apps/*/agents/*/module.mjs -g '*.ts' -g '*.mjs' -g '!*.d.ts'",
)
  .toString()
  .trim()
  .split("\n")
  .filter((p) => !/(^|\/)(__tests__|tests?|fixtures|vendor|dist|node_modules)\/|\.(test|spec)\./.test(p))
  .sort();
const syntax = {
  IfStatement: "ifs",
  ConditionalExpression: "cond",
  SwitchCase: "cases",
  CatchClause: "catch",
};
const files = paths.map((path) => {
  const source = fs.readFileSync(path, "utf8");
  // Node's strip-only mode cannot parse TS constructor parameter properties.
  // Mask modifiers only in constructor signatures of the two relevant packages.
  const input = /^packages\/agentloop-(identity|local-runtime)\//.test(path)
    ? source.replace(/\bconstructor\s*\([\s\S]*?\)\s*\{/g, (ctor) =>
        ctor.replace(/\b(?:private|public|protected|readonly)\s+(?:readonly\s+)?(?=\w+\??\s*[:=])/g, (part) =>
          part.replace(/\S/g, " "),
        ),
      )
    : source;
  const tree = acorn.parse(path.endsWith(".ts") ? stripTypeScriptTypes(input) : input, {
    ecmaVersion: "latest",
    sourceType: "module",
    allowHashBang: true,
  });
  const row = {
    path,
    lines: source.trimEnd().split("\n").length,
    ifs: 0,
    cond: 0,
    cases: 0,
    catch: 0,
    coalesce: 0,
    or: 0,
  };
  function visit(node) {
    if (!node?.type) return;
    const key =
      syntax[node.type] ??
      (node.type === "LogicalExpression"
        ? node.operator === "??"
          ? "coalesce"
          : node.operator === "||"
            ? "or"
            : undefined
        : undefined);
    if (key) row[key]++;
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child?.type) visit(child);
    }
  }
  visit(tree);
  return row;
});
console.log(Object.keys(files[0]).join("\t"));
for (const file of files) console.log(Object.values(file).join("\t"));
