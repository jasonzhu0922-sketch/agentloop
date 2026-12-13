import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { removeSkillPackage } from "../src/skills/skill-package.ts";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";

const catalog = process.env.AGENTLOOP_BUILTIN_SKILL_TEST_ROOT ?? resolve(import.meta.dirname, "../../agentloop-skills/skills");
const dashboard = join(catalog, "build-dashboard");

test("Skill discovery snapshots include the offline assembler and library with stable identity across refresh", {
  skip: !process.env.AGENTLOOP_BUILTIN_SKILL_TEST_ROOT && !existsSync(dashboard) ? "Built-in Skill catalog is outside this Runtime distribution" : false,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "dashboard-skill-consumer-"));
  const db = new AppDatabase(":memory:");
  t.after(async () => { await db.close(); await removeSkillPackage(root); });
  const skills = new SkillService(db, { skillPackageRoots: [dashboard],
    packageStoreRoot: join(root, "packages") });
  await skills.syncSkillDirectories();
  assert.deepEqual(skills.loadDiagnostics(), []);
  const skill = (await skills.resolveForConversation("owner")).find(item => item.id === "discovered:build-dashboard")!;
  assert.ok(skill);
  assert.ok(skill.package);
  assert.notEqual(skill.contentHash, "553e09c55cc731950836e36cdb015f04da270b68fb90366e35e0fa0ccaf6ca9e");
  const snapshot = skill.package.root;
  assert.ok((await stat(join(snapshot, "assets/chart-4.5.1.umd.min.js"))).size > 200000);
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const input = join(workspace, "draft.html"), output = join(workspace, "final.html");
  await writeFile(input, '<!doctype html><html><head><script data-inline-library="chart.js"></script></head><body><canvas id="chart"></canvas></body></html>');
  const executor = new ComputerExecutor(workspace, { commandRoots: [{ id: "@skills/build-dashboard", path: snapshot }] });
  const assembled = await executor.runCommand({ command: "python3", cwd: "@skills/build-dashboard",
    args: ["scripts/build_offline.py", "--input", "@workspace/draft.html", "--output", "@workspace/final.html"], timeoutMs: 5000 });
  assert.equal(assembled.exitCode, 0, assembled.stderr);
  assert.ok((await readFile(output, "utf8")).length > 200000);
  await skills.assertIntegrity([skill]);
  await skills.syncSkillDirectories();
  assert.equal((await skills.resolveForConversation("owner")).find(item => item.id === skill.id)?.contentHash, skill.contentHash);
});
