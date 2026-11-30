import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

// Read only the requested Run's local immutable event archive. Output contains
// identities, hashes, counts and verdicts, never dialogue, stdout or Skill bodies.
const [archive, output, installed] = process.argv.slice(2);
if (!archive || !output) throw new Error("Usage: node scripts/replay-skill-instruction-lifecycle.mjs <events-directory> <report.json> [installed-kernel-directory]");
const kernel = resolve(import.meta.dirname, "..");
const { deriveSkillLifecycle } = await import(pathToFileURL(join(kernel, "src/runtime/skill-activation.ts")));
const { ContextAssembler } = await import(pathToFileURL(join(kernel, "src/runtime/context-assembler.ts")));
const { modelInvocationComposition } = await import(pathToFileURL(join(kernel, "src/runtime/model-streaming.ts")));
const { createCapabilityGrant } = await import(pathToFileURL(join(kernel, "src/runtime/capability-grant.ts")));
const hashes = [];
const events = [];
for (const file of (await readdir(archive)).filter(name => name.endsWith(".json"))) {
  const bytes = await readFile(join(archive, file));
  hashes.push({ file, sha256: createHash("sha256").update(bytes).digest("hex") });
  for (const row of JSON.parse(bytes)) events.push({ seq: row.seq, type: row.type, data: JSON.parse(row.payload_json) });
}
events.sort((a, b) => a.seq - b.seq);
const loaded = events.find(event => event.type === "tool.completed" && event.data.toolName === "load_skill" && event.data.skillActivation);
assert.ok(loaded, "archive must include an acknowledged Skill load");
const identity = loaded.data.skillActivation;
const skills = [{ id: identity.skillId, name: loaded.data.result.match(/name="([^"]+)"/)?.[1] ?? identity.skillId,
  ownerUserId: identity.actorUserId, contentHash: identity.contentHash, package: { packageHash: identity.packageHash } }];
const grant = createCapabilityGrant({ actorUserId: identity.actorUserId, runId: identity.runId, planId: identity.planId, stepId: identity.stepId,
  depth: 0, allowedToolNames: [], allowedSkillIds: [identity.skillId] });
const eviction = events.find(event => event.type === "skill.activation.expired");
assert.ok(eviction, "archive must include the reported eviction boundary");
const installedDerive = installed ? (await import(pathToFileURL(join(resolve(installed), "dist/runtime/skill-activation.js")))).deriveSkillLifecycle : undefined;
const checkpoints = [];
for (const seq of [eviction.seq - 1, eviction.seq, events.at(-1).seq]) {
  const prefix = events.filter(event => event.seq <= seq);
  const state = deriveSkillLifecycle(prefix, skills, grant);
  assert.equal(state.instructions.length, 1);
  assert.equal(state.instructions[0].body, loaded.data.result, "replay uses exact acknowledged bytes, not current files");
  const assembler = new ContextAssembler({ runId: identity.runId, systemPrompt: "Archive replay fixture",
    runtimeContext: { phase: "execution", content: "Continue from acknowledged Runtime facts." },
    currentSkillInstructions: () => state.instructions, currentSkillReloads: () => state.reloadRequired,
    model: { limits: { contextWindowTokens: 128_000, maxOutputTokens: 2_000 }, complete: async () => { throw new Error("No live model invocation in event replay"); } },
  });
  const assembled = await assembler.assemble([{ role: "user", content: "Continue the selected operation." }], []);
  const composition = modelInvocationComposition({ runId: identity.runId, systemPrompt: "Archive replay fixture",
    runtimeContext: assembled.runtimeContext, messages: assembled.messages, tools: [] });
  checkpoints.push({ throughSeq: seq, installedActive: installedDerive?.(prefix, skills, grant).active,
    sourceActive: state.active, exactBodySha256: state.instructions[0].bodySha256,
    characters: state.instructions[0].body.length, requestResidency: composition.skillInstructionDiagnostics });
}
const requests = events.filter(event => event.type === "model.request.started" && event.data.phase === "execution");
const observedRequests = requests.filter(event => [20, 21].includes(event.data.step)).map(event => ({
  seq: event.seq, step: event.data.step, toolCount: event.data.toolCount,
  composition: event.data.contextComposition ?? event.data.composition,
}));
// composition above is already size/hash telemetry, not request contents.
const report = { schema: "agentloop.skillInstructionReplay/v1", runId: identity.runId, eventCount: events.length,
  archiveFiles: hashes, eviction, observedRequests, checkpoints,
  validation: "Exact acknowledged body is recoverable and protected once at every replay checkpoint. This is event replay, not a consumer upgrade or a new live-model Run." };
await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ eventCount: events.length, checkpoints: checkpoints.map(point => ({ seq: point.throughSeq, active: point.sourceActive.length, characters: point.characters })), output }));
