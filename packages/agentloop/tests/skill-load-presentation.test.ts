import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectSkillPackage } from "../src/skills/skill-package.ts";
import { readSkillExecutionManifest } from "../src/skills/skill-execution-manifest.ts";
import { formatLoadedSkill } from "../src/skills/skill-context.ts";
import { createSkillLoader } from "../src/tools/skill-loader.ts";
import { createSkillActionTools } from "../src/tools/skill-action-tools.ts";
import { ToolRegistry, type RuntimeTool } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";

const instructions = [
  "Preserve the full domain request structure inside request-text: source identity, selected grain, query text and supporting evidence references.",
  "A string schema does not replace these domain requirements. SQL expressions and JSON text must retain Unicode, NULL, numbers and booleans exactly.",
  "Read references/request-guide.md only when needed. User approval remains required for writes.",
  "An original author example is retained verbatim: python3 scripts/example.py --explain.",
].join("\n");

async function fixture(t: test.TestContext) {
  const root = await fs.mkdtemp(join(tmpdir(), "skill-load-presentation-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(join(root, "scripts"));
  await fs.writeFile(join(root, "SKILL.md"), `---\nname: records-kit\ndescription: Bounded record operations\n---\n${instructions}\n`);
  await fs.writeFile(join(root, "scripts/task.mjs"), "// diagnostic-only fixture\n");
  const inputs = [
    { name: "request-text", description: "JSON text containing source identity, grain, SQL and evidence references; preserve NULL and Unicode.", required: true, schema: { type: "string", maxLength: 20000 }, serialization: "text" },
    { name: "count", description: "Bounded number of records.", required: true, schema: { type: "integer", minimum: 1, maximum: 9 }, serialization: "json" },
    { name: "enabled", description: "Explicit selection flag.", required: true, schema: { type: "boolean" }, serialization: "json" },
    { name: "source", description: "Immutable source file.", required: true, schema: { type: "string" }, serialization: "text", evidenceInput: "immutable_workspace_artifact" },
  ];
  await fs.writeFile(join(root, "agentloop.executors.json"), JSON.stringify({ schema: "agentloop.skillExecutors/v2", executors: [{
    id: "records", description: "Record operations", command: "bound-runtime-command", script: "scripts/task.mjs",
    actions: Array.from({ length: 15 }, (_, i) => ({ id: `action-${i}`, description: `Record operation ${i}.`, effect: "read", replayPolicy: "safe",
      inputs, args: ["--private-binding", String(i), ...inputs.map(input => `{{${input.name}}}`)], result: "Observed records with evidence receipts.", producesEvidenceKinds: ["source_summary"] })),
  }] }));
  const inspected = await inspectSkillPackage(root);
  const skill: PrivateSkill = { id: "records-kit", ownerUserId: "owner", name: "records-kit", description: inspected.description,
    instructions: inspected.instructions, version: 1, contentHash: inspected.packageHash, sourceKind: "package", updatedAt: 0,
    package: { root, packageHash: inspected.packageHash, entrypointPath: "SKILL.md", fileCount: inspected.fileCount, totalBytes: inspected.totalBytes } };
  const manifests = new Map([[skill.id, await readSkillExecutionManifest(root)]]);
  const scope = { actorUserId: "owner", runId: "run", planId: "plan", stepId: "step" };
  const command: RuntimeTool<unknown> = { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"),  name: "computer_run_command", description: "Bound command transport", effect: "read", replaySafe: true,
    inputSchema: { type: "object", properties: {} }, parse: value => value, execute: async () => { throw new Error("No command needed to load a Skill"); } };
  const actions = createSkillActionTools({ commandTool: command, skills: [skill], manifests, scope });
  const grant = createCapabilityGrant({ ...scope, depth: 0, allowedSkillIds: [skill.id], allowedToolNames: [command.name, "load_skill", ...actions.map(action => action.name)],
    skillExecutionRoots: [{ id: "root", skillId: skill.id, name: skill.name, path: root, cwd: "@skills/records-kit" }] });
  const loader = createSkillLoader([skill]);
  const registry = new ToolRegistry([command, loader, ...actions]);
  return { skill, manifests, actions, grant, registry, loader, inputs };
}

function assertPresentation(content: string, f: Awaited<ReturnType<typeof fixture>>) {
  assert.ok(content.includes(f.skill.instructions), "Original instructions must survive byte-for-byte");
  assert.match(content, /Runtime-authoritative Human-in-the-Loop decisions/);
  assert.match(content, /Read-only Skill reference root: @skills\/records-kit/);
  assert.match(content, /agentloop\.executors\.json for diagnostics/);
  assert.match(content, /@workspace\/<relative-path>/);
  const generated = content.slice(0, content.indexOf(f.skill.instructions));
  assert.doesNotMatch(generated, /bound-runtime-command|scripts\/task\.mjs|--private-binding|<args>|<input |<result>|computationInputs|set cwd|computer_run_command\.cwd/);
  for (const input of f.inputs) assert.ok(!generated.includes(input.description));
  for (const action of f.actions) {
    assert.equal(generated.split(`tool="${action.name}"`).length - 1, 1, "Each exact tool name has one navigation entry");
    assert.ok(!generated.includes(action.description), "Native descriptions must not be duplicated");
  }
  assert.equal((generated.match(/<produces_evidence_kinds>source_summary/g) ?? []).length, 15, "Evidence semantics absent from native schemas remain available");
}

test("actual load_skill result preserves domain guidance and exact navigation without repeating native contracts or execution templates", async t => {
  const f = await fixture(t);
  const content = String(await f.loader.execute({ grant: f.grant }, f.loader.parse({ name: f.skill.name })));
  assertPresentation(content, f);
  const noManifest = formatLoadedSkill(f.skill, { executionCwd: () => "@skills/records-kit" });
  assert.match(noManifest, /set cwd to "@skills\/records-kit"/, "Skills without native actions retain direct command guidance");
});

test("final model requests expose full action schemas immediately after the committed load with no discovery turn", async t => {
  const f = await fixture(t);
  const events: any[] = [];
  const metrics: { tools: number; schemaCharacters: number }[] = [];
  let calls = 0;
  await runAgentLoop({ runId: "run", input: "Apply records-kit", systemPrompt: "Follow the bound Skill", maxSteps: 2,
    tools: f.registry, grant: f.grant, availableSkills: [f.skill], emit: event => { events.push(event); },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      calls++;
      metrics.push({ tools: request.tools.length, schemaCharacters: JSON.stringify(request.tools).length });
      const native = request.tools.filter(tool => tool.name.startsWith("skill_"));
      if (calls === 1) {
        assert.equal(native.length, 0);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "load", name: "load_skill", arguments: { name: f.skill.name } }] };
      }
      assert.equal(calls, 2);
      assert.equal(native.length, 15);
      assert.ok(events.some(event => event.type === "tool.completed" && event.data.toolName === "load_skill"));
      const load = events.find(event => event.type === "tool.completed" && event.data.toolName === "load_skill");
      assertPresentation(load.data.result, f);
      for (const action of f.actions) {
        const exposed = native.find(tool => tool.name === action.name)!;
        assert.equal(exposed.description, action.description);
        for (const input of f.inputs) {
          assert.deepEqual((exposed.inputSchema.properties as any)[input.name], { ...input.schema, description: input.evidenceInput
            ? input.description + " Workspace-relative file path from the receipt (optional @workspace/ prefix)." : input.description });
          assert.ok((exposed.inputSchema.required as string[]).includes(input.name));
        }
        assert.equal(exposed.inputSchema.additionalProperties, false);
      }
      return { content: "The exact Skill is loaded.", finishReason: "stop", toolCalls: [] };
    } },
  });
  assert.equal(calls, 2, "No separate discovery or load-confirmation model request");
  assert.equal(metrics[1]!.tools - metrics[0]!.tools, 15);
  t.diagnostic(JSON.stringify({ fixture: "15 generic manifest actions", requests: metrics }));
});
