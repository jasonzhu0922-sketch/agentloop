import assert from "node:assert/strict";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { inspectSkillPackage } from "../src/skills/skill-package.ts";
import { readSkillExecutionManifest } from "../src/skills/skill-execution-manifest.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { createSkillActionTools, skillActionToolName } from "../src/tools/skill-action-tools.ts";
import { createSkillLoader } from "../src/tools/skill-loader.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const catalog = process.env.AGENTLOOP_BUILTIN_SKILL_TEST_ROOT ?? resolve(import.meta.dirname, "../../agentloop-skills/skills");
const root = join(catalog, "pptx");

test("the discovered PPTX Skill loads by identity and its actual native tools build and inspect an editable deck", {
  skip: !process.env.AGENTLOOP_BUILTIN_SKILL_TEST_ROOT && !existsSync(root) ? "Built-in Skill catalog is outside this Runtime distribution" : false,
}, async t => {
  const workspace = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "pptx-workflow-")));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const inspected = await inspectSkillPackage(root);
  const skill: PrivateSkill = { id: "discovered:pptx", name: inspected.name, ownerUserId: "owner", sourceKind: "package",
    version: 1, updatedAt: 0, description: inspected.description, instructions: inspected.instructions, agentLoop: inspected.agentLoop,
    contentHash: inspected.packageHash, package: { root, packageHash: inspected.packageHash, entrypointPath: "SKILL.md",
      fileCount: inspected.fileCount, totalBytes: inspected.totalBytes } };
  const manifest = await readSkillExecutionManifest(root);
  const scope = { actorUserId: "owner", runId: "pptx-workflow", planId: "plan", stepId: "deck" };
  const computer = createComputerTools(new ComputerExecutor(workspace, { executableAliases: { node: process.execPath } }));
  const command = computer.find(tool => tool.name === "computer_run_command")!;
  const actions = createSkillActionTools({ commandTool: command, skills: [skill], manifests: new Map([[skill.id, manifest]]), scope });
  const registry = new ToolRegistry([command, createSkillLoader([skill]), ...actions]);
  const grant = createCapabilityGrant({ ...scope, depth: 0, workspaceRoot: workspace, allowedSkillIds: [skill.id],
    allowedToolNames: [command.name, "load_skill", ...actions.map(tool => tool.name)],
    skillExecutionRoots: [{ id: "pptx-root", skillId: skill.id, name: skill.name, path: root, cwd: "@skills/pptx" }] });
  await fs.writeFile(join(workspace, "deck.json"), JSON.stringify({ schema: "agentloop.pptxDeckSpec/v1", layout: "wide", title: "Game pitch",
    slides: [{ elements: [{ id: "title", type: "text", text: "可编辑游戏推介", options: { x: 1, y: 1, w: 10, h: 1, fontSize: 28 } }] }] }));
  const build = skillActionToolName(skill, "native-pptx", "build");
  const inspect = skillActionToolName(skill, "native-pptx", "inspect");
  let calls = 0;
  const result = await runAgentLoop({ runId: scope.runId, systemPrompt: "Use the bound Skill and report observed facts.", input: "制作游戏推介演示文稿",
    grant, tools: registry, availableSkills: [skill], maxSteps: 4, emit: () => {},
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      calls++;
      if (calls === 1) {
        assert.ok(!request.tools.some(tool => tool.name === build));
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "load", name: "load_skill", arguments: { name: "pptx" } }] };
      }
      assert.ok(request.tools.some(tool => tool.name === build));
      assert.ok(request.tools.some(tool => tool.name === inspect));
      if (calls === 2) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "build", name: build,
        arguments: { "spec-path": "@workspace/deck.json", "output-path": "@workspace/deck.pptx" } }] };
      if (calls === 3) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "inspect", name: inspect,
        arguments: { "input-path": "@workspace/deck.pptx", "report-path": "@workspace/inspection.json" } }] };
      return { content: "已生成一页可编辑演示文稿，结构检查已读取其文字；尚未完成渲染检查。", finishReason: "stop", toolCalls: [] };
    } },
  });
  assert.equal(calls, 4, "the correct workflow has no additional discovery or repair calls");
  assert.deepEqual(result.activatedSkillNames, ["pptx"]);
  for (const id of ["load", "build", "inspect"]) {
    const evidence = result.toolEvidence.find(item => item.toolCallId === id)!;
    assert.equal(evidence.isError, false, evidence.result);
  }
  const report = JSON.parse(await fs.readFile(join(workspace, "inspection.json"), "utf8"));
  assert.equal(report.schema, "agentloop.pptxInspection/v1");
  assert.equal(report.artifact.slideCount, 1);
  assert.deepEqual(report.artifact.requiredEntriesMissing, []);
  assert.equal(report.slides[0].text, "可编辑游戏推介");
  assert.ok((await fs.stat(join(workspace, "deck.pptx"))).size > 0);
});
