import { mkdir, writeFile, readFile, cp, symlink } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(process.env.FIRST_DECISION_VERIFICATION_ROOT ?? dirname(fileURLToPath(import.meta.url)));
const repo = resolve(root, "../..");
const candidate = join(root, "candidate");
const tsc = join(repo, "node_modules/.bin/tsc");
const results = {};
async function run(name, command, args) {
  const chunks = [];
  const exitCode = await new Promise((accept, reject) => {
    const child = spawn(command, args, { cwd: repo, env: process.env });
    child.stdout.on("data", data => chunks.push(data));
    child.stderr.on("data", data => chunks.push(data));
    child.on("error", reject); child.on("exit", accept);
  });
  const output = Buffer.concat(chunks).toString();
  await writeFile(join(root, name + ".log"), output);
  results[name] = { exitCode, summary: output.split("\n").filter(line => /ℹ (tests|pass|fail|skipped|duration)|✖|error TS/.test(line)).slice(-20) };
  console.log(JSON.stringify({ name, exitCode,
    diagnostics: output.split("\n").filter(line => line.includes("error TS")).length,
    summary: results[name].summary.filter(line => !line.includes("error TS")) }));
  return exitCode;
}
await mkdir(candidate, { recursive: true });
if (await run("build-kernel-candidate", tsc, ["-p", join(repo, "packages/agentloop/tsconfig.json"), "--outDir", join(candidate, "dist")])) process.exit(1);
await cp(join(repo, "packages/agentloop/src/assets"), join(candidate, "dist/assets"), { recursive: true });
await writeFile(join(candidate, "package.json"), JSON.stringify({ type: "module", name: "@zhujun/agentloop", exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } } }));
await symlink(join(repo, "node_modules"), join(candidate, "node_modules")).catch(error => { if (error.code !== "EEXIST") throw error; });
const loader = join(root, "candidate-loader.mjs");
await writeFile(loader, `import { registerHooks } from "node:module";\nregisterHooks({ resolve(specifier, context, next) {\nif (specifier === "@zhujun/agentloop") return { url: ${JSON.stringify(pathToFileURL(join(candidate, "dist/index.js")).href)}, shortCircuit: true };\nreturn next(specifier, context);\n} });\n`);
const configs = {
  local: join(repo, "packages/agentloop-local-runtime/tsconfig.json"),
  desktop: join(repo, "apps/agentloop-desktop/tsconfig.json"),
  multi: join(repo, "apps/agentloop-multi-runtime/tsconfig.json"),
  data: "/Users/zhujun/coding/data-agent/tsconfig.json",
};
for (const [name, original] of Object.entries(configs)) {
  const configPath = join(root, "tsconfig-" + name + ".json");
  let projection = {};
  if (name === "multi") {
    // The existing fixture deep-imports the installed kernel. Keep that
    // fixture's candidate type identities consistent with its public imports.
    const fixtures = [
      [join(repo, "apps/agentloop-multi-runtime/tests/attachment-xlsx.test.ts"), join(root, "attachment-xlsx-candidate.test.ts")],
      [join(repo, "apps/agentloop-multi-runtime/tests/fixtures/report-planning-tools.ts"), join(root, "report-planning-tools-candidate.ts")],
    ];
    for (const [fixture, projected] of fixtures) {
    const content = (await readFile(fixture, "utf8")).replace(/from "(\.[^"]+)"/g, (_all, specifier) => {
      const target = resolve(dirname(fixture), specifier), installed = join(repo, "packages/agentloop/dist/");
      const selected = target.startsWith(installed) ? join(candidate, "dist", target.slice(installed.length)) : target;
      const local = relative(root, selected);
      return `from "${local.startsWith(".") ? local : "./" + local}"`;
    });
    await writeFile(projected, content);
    }
    projection = { include: ["src/**/*.ts", "tests/**/*.ts", "agents/report-agent/src/**/*.ts"].map(path => join(dirname(original), path)).concat(fixtures.map(([, projected]) => projected)), exclude: fixtures.map(([fixture]) => fixture) };
  }
  await writeFile(configPath, JSON.stringify({ extends: original, compilerOptions: { noEmit: true,
    paths: { "@zhujun/agentloop": [join(candidate, "dist/index.d.ts")] } }, ...projection }, null, 2));
  await run("typecheck-" + name, tsc, ["-p", configPath]);
  if (name === "multi") {
    const sourceConfig = join(root, "tsconfig-multi-source.json");
    await writeFile(sourceConfig, JSON.stringify({ extends: configPath,
      include: ["src/**/*.ts", "agents/report-agent/src/**/*.ts"].map(path => join(dirname(original), path)), exclude: [] }, null, 2));
    await run("typecheck-multi-source", tsc, ["-p", sourceConfig]);
    await run("typecheck-multi-installed-baseline", tsc, ["-p", original, "--noEmit"]);
  }
  if (name === "data") {
    const sourceConfig = join(root, "tsconfig-data-source.json");
    await writeFile(sourceConfig, JSON.stringify({ extends: configPath, include: [join(dirname(original), "src/**/*.ts")], exclude: [] }, null, 2));
    await run("typecheck-data-source", tsc, ["-p", sourceConfig]);
    await run("typecheck-data-installed-baseline", tsc, ["-p", original, "--noEmit"]);
  }
}
await run("multi-candidate", process.execPath, ["--import", loader, "--test",
  "apps/agentloop-multi-runtime/tests/goal-execution-runtime.test.ts",
  "apps/agentloop-multi-runtime/tests/agent-runtime-factory.test.ts",
  "apps/agentloop-multi-runtime/tests/work-transition-runtime.test.ts",
  "apps/agentloop-multi-runtime/tests/prompt-prefix-proxy.test.ts"]);
await run("local-candidate", process.execPath, ["--import", loader, "--test",
  "packages/agentloop-local-runtime/tests/local-runtime.test.ts",
  "packages/agentloop-local-runtime/tests/evaluation-contract.test.ts",
  "packages/agentloop-local-runtime/tests/model-settings.test.ts"]);
await run("desktop-candidate", process.execPath, ["--import", loader, "--test",
  "apps/agentloop-desktop/tests/conversation.test.ts", "apps/agentloop-desktop/tests/assessment-progress.test.mjs"]);
await writeFile(join(root, "consumer-results.json"), JSON.stringify(results, null, 2) + "\n");
if (Object.values(results).some(result => result.exitCode)) process.exitCode = 1;
