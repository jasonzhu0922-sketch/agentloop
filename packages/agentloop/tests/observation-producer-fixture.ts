import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { ComputerExecutor, type ComputerExecutorOptions } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { createSkillActionTools } from "../src/tools/skill-action-tools.ts";
import { createSkillLoader } from "../src/tools/skill-loader.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { readSkillExecutionManifest } from "../src/skills/skill-execution-manifest.ts";
import { inspectSkillPackage } from "../src/skills/skill-package.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";
import type { SkillObservationRecipe } from "../src/runtime/observation-identity.ts";
import { resolveSkillWorkflowEvidenceBindings } from "../src/runtime/decision-binding.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { RuntimeResultRepository } from "../src/runtime/runtime-result-repository.ts";
import { createRuntimeResult, type RuntimeResultRef } from "../src/runtime/runtime-result.ts";
import type { AgentLoopOptions } from "../src/runtime/agent-loop.ts";

export const observationScope = { actorUserId: "observation-owner", runId: "observation-run", planId: "observation-plan", stepId: "leaf" };
export const neutralRecipe = (): SkillObservationRecipe => ({ schema: "agentloop.observationRecipe/v1", capability: "neutral-records",
  source: { id: "neutral-catalog", version: "unknown" }, semanticInputs: ["request"], dependencyInputs: ["source"], publicationInputs: ["output"],
  selections: (["value", "scope", "completeness", "status", "caveats"] as const).map((role, index) => ({ role,
    pointer: "/stdout", encoding: "json-string", select: ["/dataset", "/scope", "/coverage", "/status", "/caveats"][index] })),
  acquisition: { kind: { pointer: "/stdout", encoding: "json-string", select: "/acquisition/kind" },
    origin: { pointer: "/stdout", encoding: "json-string", select: "/acquisition/origin" },
    collectedAt: { pointer: "/stdout", encoding: "json-string", select: "/acquisition/collectedAt" } } });

export async function observationFixture(t: TestContext, options: { executor?: ComputerExecutorOptions; recipe?: SkillObservationRecipe; script?: string } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "observation-contract-")));
  const workspace = join(root, "workspace"), packageRoot = join(root, "package");
  await fs.mkdir(workspace); await fs.mkdir(join(packageRoot, "scripts"), { recursive: true });
  await fs.writeFile(join(workspace, "source.json"), '{"row_count":0,"rows":[],"dataset_complete":true}');
  await fs.writeFile(join(packageRoot, "SKILL.md"), "---\nname: neutral-observer\ndescription: Acquire scoped neutral records\n---\nUse the declared execute interface.\n");
  const declaration = { schema: "agentloop.skillExecutors/v3", executors: [{ id: "records", description: "Neutral finite observations",
    command: "fixture-node", script: "scripts/observe.mjs", actions: [{ id: "execute", description: "Observe exact values and publish a selected file",
      effect: "read", replayPolicy: "safe", args: ["{{request}}", "{{source}}", "{{output}}"], result: "Exact records with scope and coverage",
      inputs: [{ name: "request", required: true, serialization: "json", description: "Effective selection and limits", schema: { type: "object", additionalProperties: false,
        properties: { ...Object.fromEntries(["entity", "period", "format", "sourceVersion", "authorizationScope"].map(key => [key, { type: "string" }])),
          note: { type: "string" },
          columns: { type: "array", items: { type: "string" } }, limit: { type: "integer" } },
        required: ["entity", "period", "format", "sourceVersion", "authorizationScope", "columns", "limit"] } },
        ...["source", "output"].map(name => ({ name, required: true, serialization: "text", description: name, schema: { type: "string" } }))],
      observation: options.recipe ?? neutralRecipe() }] }] };
  await fs.writeFile(join(packageRoot, "agentloop.executors.json"), JSON.stringify(declaration));
  await fs.writeFile(join(packageRoot, "scripts/observe.mjs"), options.script
    ?? await fs.readFile(new URL("../examples/observation-producer/scripts/observe.mjs", import.meta.url), "utf8"));
  const inspected = await inspectSkillPackage(packageRoot);
  const skill: PrivateSkill = { id: "neutral-observer", name: "neutral-observer", ownerUserId: observationScope.actorUserId,
    description: inspected.description, instructions: inspected.instructions, sourceKind: "package", version: 1, contentHash: inspected.packageHash, updatedAt: 0,
    package: { root: packageRoot, entrypointPath: "SKILL.md", packageHash: inspected.packageHash, fileCount: inspected.fileCount, totalBytes: inspected.totalBytes } };
  const manifests = new Map([[skill.id, await readSkillExecutionManifest(packageRoot)]]);
  const database = new AppDatabase(":memory:");
  t.after(async () => { await database.close(); await fs.rm(root, { recursive: true, force: true }); });
  await database.prepare("INSERT INTO runs(id,owner_user_id,parent_run_id,depth,allow_dangerous_tools,status,input,created_at) VALUES(?,?,NULL,0,0,'running','neutral observation',?)")
    .run(observationScope.runId, observationScope.actorUserId, Date.now());
  await database.prepare("INSERT INTO plans(id,run_id,version,goal,selected_skill_ids_json,input_bindings_json,status,created_at,updated_at) VALUES(?,?,1,'neutral observation','[]','[]','running',?,?)")
    .run(observationScope.planId, observationScope.runId, Date.now(), Date.now());
  const actions = new RuntimeActionRepository(database), results = new RuntimeResultRepository(database);
  const base = new ToolRegistry(createComputerTools(new ComputerExecutor(workspace, { executableAliases: { "fixture-node": process.execPath }, ...options.executor })));
  const named = createSkillActionTools({ commandTool: base.getTool("computer_run_command"), skills: [skill], manifests, scope: observationScope });
  const registry = base.withTools([...named, createSkillLoader([skill]), createResultTool(results)]);
  const grant = createCapabilityGrant({ ...observationScope, depth: 0, workspaceRoot: workspace, allowedToolNames: ["computer_run_command", "load_skill", "read_result", named[0]!.name],
    allowedSkillIds: [skill.id], workflowEvidenceBindings: resolveSkillWorkflowEvidenceBindings({ skills: [skill], manifests }),
    skillExecutionRoots: [{ id: `skill:${skill.id}`, skillId: skill.id, name: skill.name, path: packageRoot, cwd: `@skills/${skill.name}` }] });
  const activation = { ...observationScope, skillId: skill.id, contentHash: skill.contentHash, packageHash: skill.package!.packageHash };
  const tools = registry.materialize(grant, { skillActivations: [activation] });
  const tracker: NonNullable<AgentLoopOptions["actionTracker"]> = { executeToolCall: async (input, operation) => {
    let resultRef: RuntimeResultRef | undefined;
    const value = await actions.execute({ runId: grant.runId, planId: grant.planId, stepId: grant.stepId, kind: "tool_call",
      replayPolicy: input.replaySafe ? "safe" : "unsafe", deadlineMs: 10_000, metadata: { toolCallId: input.toolCallId, toolName: input.toolName },
      ...(input.publishesRuntimeResult ? { prepareResult: async (value: unknown, action: { id: string }) => {
        const result = createRuntimeResult({ kind: "tool", producer: { ...observationScope, actionId: action.id, toolCallId: input.toolCallId, toolName: input.toolName },
          value, publication: { status: "committed" } }); resultRef = result.ref; return result;
      } } : {}) }, operation);
    return { value, resultRef };
  } };
  const parameters = (changes: Record<string, unknown> = {}) => ({ request: { entity: "A", period: "H1", columns: ["value"], format: "json", limit: 10, sourceVersion: "unknown", authorizationScope: "A-only" },
    source: "@workspace/source.json", output: "@workspace/check3.json", ...changes });
  const execute = async (id: string, changes: Record<string, unknown> = {}) => {
    const prepared = tools.prepare({ id, name: named[0]!.name, arguments: parameters(changes) });
    return tracker.executeToolCall({ step: 1, toolCallId: id, toolName: named[0]!.name, replaySafe: false, publishesRuntimeResult: true }, () => prepared.execute({ grant }));
  };
  return { root, workspace, packageRoot, declaration, skill, registry, grant, tools, tracker, actions, results, named: named[0]!, execute, parameters, database };
}
