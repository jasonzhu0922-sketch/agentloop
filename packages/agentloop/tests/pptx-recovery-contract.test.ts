import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { createSkillActionTools, skillActionToolName } from "../src/tools/skill-action-tools.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { inspectSkillPackage } from "../src/skills/skill-package.ts";
import { readSkillExecutionManifest } from "../src/skills/skill-execution-manifest.ts";
import { ArtifactRepairProgress } from "../src/runtime/artifact-repair-progress.ts";

const execute = promisify(execFile);
const catalog = process.env.AGENTLOOP_BUILTIN_SKILL_TEST_ROOT ?? resolve(import.meta.dirname, "../../agentloop-skills/skills");
const root = join(catalog, "pptx");
const script = join(root, "scripts/pptx_runtime.cjs");
const skipBuiltInSkill = !process.env.AGENTLOOP_BUILTIN_SKILL_TEST_ROOT && !existsSync(root)
  ? "Built-in Skill catalog is outside this Runtime distribution" : false;

test("LINE uses segment geometry while content boxes and out-of-canvas lines still fail", { skip: skipBuiltInSkill }, async t => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "pptx-lines-"));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const spec: any = { schema: "agentloop.pptxDeckSpec/v1", layout: "wide", slides: [{ elements: [
    { id: "horizontal", type: "shape", shape: "LINE", options: { x: 1, y: 1, w: 5, h: 0, line: { color: "000000" } } },
    { id: "vertical", type: "shape", shape: "LINE", options: { x: 2, y: 2, w: 0, h: 3, line: { color: "000000" } } },
  ] }] };
  const specPath = join(workspace, "spec.json"), report = join(workspace, "report.json"), pptx = join(workspace, "deck.pptx");
  await fs.writeFile(specPath, JSON.stringify(spec));
  const validated = JSON.parse((await execute(process.execPath, [script, "validate", specPath, report])).stdout);
  assert.equal(validated.valid, true);
  await execute(process.execPath, [script, "build", specPath, pptx]);
  const inspection = JSON.parse((await execute(process.execPath, [script, "inspect", pptx, join(workspace, "inspect.json")])).stdout);
  assert.equal(inspection.artifact.slideCount, 1); assert.deepEqual(inspection.artifact.requiredEntriesMissing, []);
  for (const element of [
    { type: "shape", shape: "LINE", options: { x: 1, y: 1, w: 0, h: 0 } },
    { type: "text", text: "content", options: { x: 1, y: 1, w: 5, h: 0 } },
    { type: "shape", shape: "LINE", options: { x: 13, y: 1, w: 2, h: 0 } },
    { type: "shape", shape: "LINE", options: { x: 1, y: 1, w: -2, h: 1 } },
  ]) {
    spec.slides[0].elements = [element]; await fs.writeFile(specPath, JSON.stringify(spec));
    await assert.rejects(execute(process.execPath, [script, "validate", specPath, report]));
    assert.equal(JSON.parse(await fs.readFile(report, "utf8")).valid, false);
  }
});

test("workspace cwd aliases bind to the scoped root and retain traversal/symlink rejection", async t => {
  const workspace = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "cwd-alias-")));
  const outside = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "cwd-outside-")));
  t.after(() => Promise.all([workspace, outside].map(path => fs.rm(path, { recursive: true, force: true }))));
  await fs.mkdir(join(workspace, "sub")); await fs.symlink(outside, join(workspace, "escape"));
  const executor = new ComputerExecutor(workspace, { executableAliases: { node: process.execPath } });
  for (const [cwd, expected] of [["@workspace", workspace], ["@workspace/sub", join(workspace, "sub")]]) {
    const result = await executor.runCommand({ command: "node", args: ["-e", "console.log(process.cwd())"], cwd, timeoutMs: 3000 });
    assert.equal(result.exitCode, 0); assert.equal(result.stdout.trim(), expected);
  }
  for (const cwd of ["@workspace/../", "@workspace/escape"]) await assert.rejects(executor.runCommand({ command: "node", args: ["-e", "process.exit(0)"], cwd, timeoutMs: 3000 }), /workspace|outside|escape/i);
});

test("real package assembly binds source pointers and intermediate progress; repeated/stale progress cannot reset the window", { skip: skipBuiltInSkill }, async t => {
  const workspace = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "pptx-repair-progress-")));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  await fs.mkdir(join(workspace, "deck/parts"), { recursive: true });
  const manifest = join(workspace, "deck/assembly.json"), part = join(workspace, "deck/parts/01.json");
  await fs.writeFile(manifest, JSON.stringify({ schema: "agentloop.pptxAssembly/v1", deck: { schema: "agentloop.pptxDeckSpec/v1", layout: "wide" }, parts: ["parts/01.json"] }));
  await fs.writeFile(part, JSON.stringify({ schema: "agentloop.pptxSlidePart/v1", slides: [{ elements: [
    { id: "outside", type: "shape", shape: "OVAL", options: { x: 1, y: -2.4, w: 5, h: 5 } },
  ] }] }));
  const inspected = await inspectSkillPackage(root);
  const skill: any = { id: "discovered:pptx", name: inspected.name, ownerUserId: "owner", sourceKind: "package", version: 1,
    updatedAt: 0, description: inspected.description, instructions: inspected.instructions, contentHash: inspected.packageHash,
    package: { root, packageHash: inspected.packageHash, entrypointPath: "SKILL.md", fileCount: inspected.fileCount, totalBytes: inspected.totalBytes } };
  const scope = { actorUserId: "owner", runId: "repair", planId: "plan", stepId: "deck" };
  const command = createComputerTools(new ComputerExecutor(workspace, { executableAliases: { node: process.execPath } })).find(tool => tool.name === "computer_run_command")!;
  const tools = createSkillActionTools({ commandTool: command, skills: [skill], manifests: new Map([[skill.id, await readSkillExecutionManifest(root)]]), scope });
  const name = skillActionToolName(skill, "native-pptx", "assemble");
  const action = tools.find(tool => tool.name === name)!;
  const grant = createCapabilityGrant({ ...scope, depth: 0, workspaceRoot: workspace, allowedSkillIds: [skill.id], allowedToolNames: [command.name, name],
    skillExecutionRoots: [{ id: "pptx-root", skillId: skill.id, name: skill.name, path: root, cwd: "@skills/pptx" }] });
  const context: any = { grant };
  const args = action.parse({ "assembly-path": "@workspace/deck/assembly.json", "spec-path": "@workspace/build/deck.json", "report-path": "@workspace/build/report.json" });
  await action.preflight?.(context, args);
  const result: any = await action.execute(context, args);
  assert.equal(result.exitCode, 1);
  assert.equal(result.repairProgress.schema, "agentloop.skillRepairProgress/v1");
  assert.equal(result.repairProgress.checks.find((check: any) => check.id === "parts_structured").passed, true);
  assert.equal(result.repairProgress.checks.find((check: any) => check.id === "deck_valid").passed, false);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.validation.diagnostics[0].source, { path: part, sha256: result.repairProgress.sourceRefs[1].sha256,
    pointer: "/slides/0/elements/0/options/y" });
  const view: any = { evidence: { workProduct: { status: "process_artifact_available" }, requiredEvidenceKinds: [], satisfiedEvidenceKinds: [] },
    workProducts: { objects: result.repairProgress.sourceRefs.map((source: any) => ({ ...source, presence: "present", checks: [] })), deliveryTargets: [] } };
  const monitor = new ArtifactRepairProgress();
  const observe = (n: number, body: any) => monitor.observe({ view, policy: { artifactDeliveryRequired: true } as any,
    latestEvidence: [{ toolCallId: `failed-${n}`, toolName: name, result: JSON.stringify(body), isError: true, operationStatus: "failed" }], toolEffect: () => "write" });
  for (let n = 1; n <= 9; n++) assert.equal(observe(n, { error: "still failed" })?.turnsWithoutDeliveryProgress, n);
  assert.equal(observe(10, result)?.turnsWithoutDeliveryProgress, 1, "proven structured inputs advance the episode; geometry still fails");
  assert.equal(observe(11, result)?.turnsWithoutDeliveryProgress, 2, "same passed stages do not reset again");
  const stale = structuredClone(result); stale.repairProgress.checks.push({ id: "other", passed: true });
  stale.repairProgress.sourceRefs[0].sha256 = "0".repeat(64);
  assert.equal(observe(12, stale)?.turnsWithoutDeliveryProgress, 3, "wrong version cannot supply progress");
});
