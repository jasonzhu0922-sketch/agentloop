import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ModelPlanner } from "../../../packages/agentloop/src/planning/planner.ts";
import { admitPlan } from "../../../packages/agentloop/src/planning/admission.ts";
import { planningCapabilitiesFromTools, planningCapabilitiesFromSkills } from "../../../packages/agentloop/src/planning/step-execution-binding.ts";
import { inspectSkillPackage } from "../../../packages/agentloop/src/skills/skill-package.ts";
import type { PrivateSkill } from "../../../packages/agentloop/src/skills/skill-service.ts";
import type { TaskSpec } from "../../../packages/agentloop/src/planning/contracts.ts";

// Read captured records only. Do not change either original Run or call a provider.
const archive = resolve("apps/agentloop-multi-runtime/data/runtime-archives/8c73d14c8ba7b021356699af84c16b429ae277088fd7612d162fefcd2f241f5e/2ec2b8927027281ada8a7bc37ac3fa74ef4804e9323c0fa5dce157098024bd39");
const snapshot = JSON.parse(await readFile(resolve(archive, "snapshots", (await readdir(resolve(archive, "snapshots")))[0]), "utf8"));
const events = (await Promise.all((await readdir(resolve(archive, "events"))).map(async file =>
  JSON.parse(await readFile(resolve(archive, "events", file), "utf8"))))).flat().sort((a, b) => a.seq - b.seq)
  .map(row => ({ seq: row.seq, type: row.type, data: JSON.parse(row.payload_json) }));
const originalDraft = events.find(event => event.type === "planning.draft.received")!.data.privatePlanDraft;
const state = JSON.parse(snapshot.tables.canonical_run_states[0].state_json);
const sources = events.find(event => event.type === "run.started")!.data.sources;
const boundIds = new Set(originalDraft.leaves.flatMap(leaf => leaf.skillBindings?.map(binding => binding.skillId) ?? []));
const skills: PrivateSkill[] = [];
for (const event of events.filter(event => event.type === "skill.directory.resolved" && boundIds.has(event.data.skillId))) {
  const inspection = await inspectSkillPackage(event.data.packageRoot);
  skills.push({ id: event.data.skillId, name: event.data.name, description: inspection.description, agentLoop: inspection.agentLoop } as PrivateSkill);
}
// Reconstruct applicable current built-in tools; the archive does not contain
// the complete original in-memory Planner catalog. Never claim exact replay of
// the provider request or execution/visual acceptance from this contract check.
const tools = ["load_skill", "read_source", "materialize_source_file", "computer_run_command", "verify_artifact_acceptance"]
  .map(name => ({ name, description: name }));
const task: TaskSpec = { runId: state.runId, canonicalState: state, availableSkills: skills, sources,
  availableTools: tools, availableToolNames: tools.map(tool => tool.name),
  availableCapabilities: [...planningCapabilitiesFromTools(tools, sources), ...planningCapabilitiesFromSkills(skills)] };
let calls = 0;
const proposal = await new ModelPlanner({ limits: { contextWindowTokens: 128000, maxOutputTokens: 16384 },
  complete: async () => { calls++; return { content: "", finishReason: "tool_calls", toolCalls: [
    { id: "captured-original", name: "submit_outcome_plan", arguments: originalDraft },
  ] }; } }, { maxPlanningTurns: 1 }).plan(task);
const plan = admitPlan({ runId: task.runId, canonicalState: state, proposal, availableSkills: skills,
  availableTools: tools, availableToolNames: new Set(task.availableToolNames), availableCapabilities: task.availableCapabilities,
  availableUploadedSourceIds: sources.map(source => source.id) });
assert.equal(calls, 1);
assert.ok(plan.steps[0]!.executionBinding.evidenceProducers.some(producer => producer.evidenceKind === "source_summary"
  && producer.resolvedToolNames.includes("read_source")));
console.log(JSON.stringify({ run: state.runId, capturedDraftSeq: events.find(event => event.type === "planning.draft.received")!.seq,
  planningCalls: calls, admitted: true, requiredKinds: plan.steps[0]!.evidenceContract!.requiredKinds,
  sourceProducer: plan.steps[0]!.executionBinding.evidenceProducers.filter(producer => producer.evidenceKind === "source_summary"),
  boundary: "Captured original draft/state/source/Skill metadata; reconstructed applicable built-in catalog; no provider or artifact execution" }, null, 2));
