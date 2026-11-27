import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readSkillExecutionManifest } from "../src/skills/skill-execution-manifest.ts";
import { createSkillActionTools } from "../src/tools/skill-action-tools.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { formatLoadedSkill } from "../src/skills/skill-context.ts";
import { decisionContextToolDefinitions } from "../src/runtime/decision-context-transport.ts";

// Read-only schema comparison. No Tool is prepared/executed and no model is called.
const consumer = resolve(process.argv[2] ?? "/Users/zhujun/coding/data-agent");
const output = resolve(process.argv[3] ?? "outputs/skill-tool-catalog-20261127/measured-consumer-schema.json");
const recordedPackageHash = "3f3ac63e3cd19d0016b0fd7a8401d53dce39fca4d5b2d83bc041f6b2a2fe0ed7";
const packageRoot = resolve(consumer, "data/files/skill-packages/discovered", recordedPackageHash);
const oldModule = async (file: string) => await import(pathToFileURL(resolve(consumer, "node_modules/@zhujun/agentloop/dist", file)).href);
const oldTransport = await oldModule("runtime/decision-context-transport.js");
const oldContext = await oldModule("skills/skill-context.js");
const oldActions = await oldModule("tools/skill-action-tools.js");
const oldManifest = await oldModule("skills/skill-execution-manifest.js");
const manifestBytes = await fs.readFile(resolve(packageRoot, "agentloop.executors.json"));
const instructions = await fs.readFile(resolve(packageRoot, "SKILL.md"), "utf8");
const skill = { id: "discovered:data-analysis", name: "data-analysis", sourceKind: "package" as const, ownerUserId: "offline", version: 1, contentHash: recordedPackageHash,
  description: "Read-only recorded package", instructions, updatedAt: 0,
  package: { root: packageRoot, packageHash: recordedPackageHash, entrypointPath: "SKILL.md" as const, fileCount: 1, totalBytes: 1 } };
const scope = { actorUserId: "offline", runId: "offline", planId: "offline", stepId: "offline" };
const commandTool = { name: "computer_run_command" } as never;
const beforeManifest = await oldManifest.readSkillExecutionManifest(packageRoot);
const manifest = await readSkillExecutionManifest(packageRoot);
const oldTools = oldActions.createSkillActionTools({ commandTool, skills: [skill], manifests: new Map([[skill.id, beforeManifest]]), scope });
const newTools = createSkillActionTools({ commandTool, skills: [skill], manifests: new Map([[skill.id, manifest]]), scope });
const plain = (tools: any[]) => tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
const registry = new ToolRegistry(newTools);
const grant = createCapabilityGrant({ ...scope, depth: 0, allowedToolNames: ["computer_run_command", ...newTools.map(tool => tool.name)], allowedSkillIds: [skill.id],
  skillExecutionRoots: [{ id: "root", skillId: skill.id, name: skill.name, path: packageRoot, cwd: `@skills/${skill.name}` }] });
const chars = (value: unknown) => JSON.stringify(value).length;
const beforeLoad = registry.materialize(grant).definitions;
assert.equal(beforeLoad.length, 0);
const afterLoad = registry.materialize(grant, { skillActivations: [{ ...scope, skillId: skill.id, contentHash: skill.contentHash, packageHash: skill.package.packageHash }] }).definitions;
assert.equal(afterLoad.length, 15);
assert.deepEqual(afterLoad, plain(oldTools), "domain schemas and named action identities stay identical for the recorded package");
const view = (entrypoints: unknown[]) => ({ executionCwd: () => `@skills/${skill.name}`, executionRootEnvName: () => "AGENTLOOP_SKILL_ROOT_DATA_ANALYSIS", executionEntrypoints: entrypoints });
const oldLoaded = oldContext.formatLoadedSkill(skill, view(beforeManifest));
const newLoaded = formatLoadedSkill(skill, view(manifest) as never);
const block = (text: string) => text.match(/<skill_execution_entrypoints>[\s\S]*?<\/skill_execution_entrypoints>/)?.[0] ?? "";
assert.ok(newLoaded.includes(instructions));
const metrics = [false, true].map(hasObservations => {
  const old = oldTransport.decisionContextToolDefinitions(plain(oldTools), hasObservations);
  const current = decisionContextToolDefinitions(afterLoad, hasObservations);
  return { hasObservations, oldActionSchemaCharacters: chars(old.definitions) - 1,
    domainActionSchemaCharacters: chars(afterLoad) - 1,
    newActionSchemaCharacters: chars(current.definitions) - 1,
    oldRepeatedProtocolCharacters: chars(old.definitions) - chars(plain(oldTools)),
    newRepeatedEnvelopeCharacters: chars(current.definitions) - chars(afterLoad),
    sharedProtocolCharacters: current.protocol?.length ?? 0,
    newActionSchemaPlusOneProtocolCharacters: chars(current.definitions) - 1 + (current.protocol?.length ?? 0),
    note: "Protocol is shared by all compatible tools, not an added copy per action; these are UTF-16 characters, not provider tokens or latency." };
});
const archive = JSON.parse(await fs.readFile(resolve(consumer, "outputs/flash-yield-latency-20261127/94fe3ebd-events.json"), "utf8"));
const oldArchiveFirst = archive.find((event: any) => event.type === "model.request.started" && event.payload.phase === "execution" && event.payload.step === 1).payload;
const data = { mode: "read-only offline schema generation", recordedPackageHash, manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"),
  actionCount: 15, registeredBeforeLoad: newTools.length, visibleBeforeLoad: beforeLoad.length, visibleAfterLoad: afterLoad.length,
  originalObservedFirstToolCount: oldArchiveFirst.request.toolCount, modeledFirstCountWithSame16GeneralTools: 16,
  afterLoadCountWithSame16GeneralTools: 31, unchangedDomainSchemas: true, metrics,
  oldLoadCharacters: oldLoaded.length, newLoadCharacters: newLoaded.length,
  oldAutomaticActionIndexCharacters: block(oldLoaded).length, newAutomaticActionIndexCharacters: block(newLoaded).length,
  originalInstructionsCharacters: instructions.length, exactInstructionsPreserved: newLoaded.includes(instructions),
  actualModelsCalled: 0, toolsExecuted: 0, latencyClaim: "not measured" };
await fs.mkdir(resolve(output, ".."), { recursive: true });
await fs.writeFile(output, JSON.stringify(data, null, 2) + "\n");
console.log(JSON.stringify(data, null, 2));
