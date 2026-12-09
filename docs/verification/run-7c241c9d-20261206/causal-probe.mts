// Diagnostic characterization, not the desired behavior or a production regression gate.
// Run from the repository root: node --test docs/verification/run-7c241c9d-20261206/causal-probe.mts
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { createSkillLoader } from "../../../packages/agentloop/src/tools/skill-loader.ts";
import { createCapabilityGrant } from "../../../packages/agentloop/src/runtime/capability-grant.ts";
import { inspectSkillPackage } from "../../../packages/agentloop/src/skills/skill-package.ts";
import type { PrivateSkill } from "../../../packages/agentloop/src/skills/skill-service.ts";
import { AppDatabase } from "../../../packages/agentloop/src/storage/database.ts";
import { RunRepository } from "../../../packages/agentloop/src/storage/repositories/run-repository.ts";
import { CanonicalRunStateRepository } from "../../../packages/agentloop/src/runtime/canonical-run-state-repository.ts";
import { HumanLoopRepository } from "../../../packages/agentloop/src/runtime/human-loop.ts";
import { assessDecisionBindings } from "../../../packages/agentloop/src/runtime/decision-ledger.ts";

const repo = resolve(import.meta.dirname, "../../..");
const archive = resolve(repo, "apps/agentloop-multi-runtime/data/runtime-archives/8c73d14c8ba7b021356699af84c16b429ae277088fd7612d162fefcd2f241f5e/dde5560b2ea88ce9c3eac461bb0596679a1909588bd8d370aa21e9a3e76e4185");
const snapshot = JSON.parse(await readFile(resolve(archive, "snapshots", (await readdir(resolve(archive, "snapshots")))[0]!), "utf8"));
const events = (await Promise.all((await readdir(resolve(archive, "events"))).map(async name =>
  JSON.parse(await readFile(resolve(archive, "events", name), "utf8"))))).flat().sort((a, b) => a.seq - b.seq)
  .map(row => ({ ...row, data: JSON.parse(row.payload_json) }));
const at = (seq: number) => events.find(row => row.seq === seq)!;
const initial = JSON.parse(snapshot.tables.canonical_run_state_revisions.find(row => row.revision === 1).state_json);

test("archive: correct PPTX format, discovered package and planning candidate precede the failure", () => {
  assert.equal(events.length, 1502);
  assert.equal(at(41).data.format, "pptx");
  assert.equal(at(29).data.skillId, "discovered:pptx");
  assert.ok(at(42).data.skills.some(skill => skill.id === "discovered:pptx"));
});

test("archive: identical discovered:pptx succeeds after the authorized leaf changes", () => {
  assert.equal(at(124).data.arguments.name, "discovered:pptx");
  assert.equal(at(137).data.error, "NOT_FOUND: Skill not found");
  assert.deepEqual(at(82).data.skills.map(skill => skill.id), ["discovered:research"]);
  assert.equal(at(566).data.arguments.name, at(124).data.arguments.name);
  assert.equal(at(581).data.skillId, "discovered:pptx");
  assert.equal(at(581).data.stepId, "outcome.2");
});

test("current loader + original immutable packages: IDs and names share the same grant boundary", async () => {
  const skills: PrivateSkill[] = await Promise.all(["research", "pptx"].map(async name => {
    const identity = events.find(row => row.type === "skill.directory.resolved" && row.data.name === name)!.data;
    const inspected = await inspectSkillPackage(identity.packageRoot);
    assert.equal(inspected.packageHash, identity.packageHash);
    return { id: identity.skillId, name, description: inspected.description, instructions: inspected.instructions,
      agentLoop: inspected.agentLoop, ownerUserId: "probe", sourceKind: "package", version: 1, updatedAt: 0,
      contentHash: inspected.packageHash, package: { root: identity.packageRoot, entrypointPath: "SKILL.md",
        packageHash: inspected.packageHash, fileCount: inspected.fileCount, totalBytes: inspected.totalBytes } };
  }));
  const loader = createSkillLoader(skills);
  for (const stepId of ["outcome.1", "outcome.2"]) {
    const step = snapshot.tables.plan_steps.find(row => row.step_id === stepId)!;
    const ids = JSON.parse(step.skill_ids_json);
    const grant = createCapabilityGrant({ actorUserId: "probe", runId: "probe", planId: "probe", stepId, depth: 0,
      allowedToolNames: ["load_skill"], allowedSkillIds: ids });
    for (const skill of skills) for (const name of [skill.id, skill.name]) {
      if (ids.includes(skill.id)) assert.match(String(await loader.execute({ grant }, loader.parse({ name }))), /<skill_content /);
      else await assert.rejects(loader.execute({ grant }, loader.parse({ name })), error => {
        assert.equal((error as { code: string }).code, "NOT_FOUND");
        assert.equal((error as Error).message, "Skill not found");
        return true;
      });
    }
  }
});

test("archive: HTML answer is committed but no canonical intent or Plan version changes", () => {
  assert.deepEqual(at(204).data.value, ["html-deck"]);
  assert.equal(at(205).data.commit.stepId, "outcome.1");
  assert.equal(at(205).data.commit.mode, "exact");
  assert.equal(at(206).data.decision, "resume_step");
  assert.equal(snapshot.tables.plans.length, 1);
  assert.equal(snapshot.tables.plans[0].version, 1);
  for (const row of snapshot.tables.canonical_run_state_revisions) {
    const state = JSON.parse(row.state_json);
    assert.equal(state.intent.revision, 1);
    assert.equal(state.intent.understanding.format, "pptx");
    assert.equal(state.intent.amendments?.length ?? 0, 0);
  }
  assert.match(at(566).data.arguments._agentloopContext.decision.progress, /html-deck/);
  assert.match(at(566).data.arguments._agentloopContext.decision.target, /pptx/);
});

test("current HIL repository: accepted answer is durable authority, not an automatic intent amendment", async t => {
  const db = new AppDatabase(":memory:"); t.after(() => db.close());
  await new RunRepository(db).insertRun({ id: initial.runId, ownerUserId: "probe", input: initial.intent.userInput,
    allowDangerousTools: false, createdAt: 1 });
  const states = new CanonicalRunStateRepository(db);
  await states.create(initial);
  const loops = new HumanLoopRepository(db);
  const original = snapshot.tables.human_loop_requests[0];
  const request = await loops.create({ runId: initial.runId, origin: "tool", kind: "selection",
    title: original.title, prompt: original.prompt, rationale: original.rationale, evidenceRefs: [],
    responseSchema: JSON.parse(original.response_schema_json), resume: JSON.parse(original.resume_json) });
  await loops.respond({ requestId: request.id, runId: initial.runId, actorUserId: "probe", expectedRevision: 1, value: ["html-deck"] });
  assert.equal((await loops.answers(initial.runId))[0]?.selectedOptions?.[0]?.id, "html-deck");
  assert.deepEqual(await states.get(initial.runId), initial);
});

test("current decision assessment: step-local option does not reconcile the downstream output contract", () => {
  const commit = at(205).data.commit;
  const assessment = { approved: true, feedback: "fixture", criteria: [], evidenceDigest: "fixture" };
  const downstream = assessDecisionBindings({ assessment, planId: commit.planId, stepId: "outcome.2", ledger: [commit], evidence: [] });
  assert.deepEqual(downstream, assessment);
});
