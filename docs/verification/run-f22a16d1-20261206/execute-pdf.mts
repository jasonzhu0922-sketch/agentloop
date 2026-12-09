import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { AgentLoopRuntimeRunPort } from "../../../apps/agentloop-multi-runtime/src/runtime-host/infrastructure/agentloop-runtime-run-port.ts";
import { createHash } from "node:crypto";
import { AppDatabase } from "../../../packages/agentloop/src/storage/database.ts";
import { SkillService } from "../../../packages/agentloop/src/skills/skill-service.ts";
import { RunService } from "../../../packages/agentloop/src/runtime/run-service.ts";
import { ModelPlanner } from "../../../packages/agentloop/src/planning/planner.ts";
import { CanonicalRunStateRepository } from "../../../packages/agentloop/src/runtime/canonical-run-state-repository.ts";
import { acceptedCanonicalDelivery } from "../../../packages/agentloop/src/runtime/canonical-run-state.ts";

// Actual isolated PDF processing and persisted delivery through RunService.
// Fixed original model decisions; no provider traffic or original Run writes.
const archive = resolve("apps/agentloop-multi-runtime/data/runtime-archives/8c73d14c8ba7b021356699af84c16b429ae277088fd7612d162fefcd2f241f5e/a46d5d4d5dfc6a277303befdef163f0198c7e13bd3fd12b5779974565ca8bbdc");
const events = (await Promise.all((await readdir(join(archive, "events"))).map(async path => JSON.parse(await readFile(join(archive, "events", path), "utf8"))))).flat()
  .sort((a, b) => a.seq - b.seq).map(row => ({ seq: row.seq, type: row.type, data: JSON.parse(row.payload_json) }));
const original = events[0].data;
const source = original.sources[0];
const materialized = JSON.parse(events.find(e => e.type === "tool.completed" && e.data.toolName === "materialize_source_file").data.result);
const bytes = await readFile(join(original.workspaceRoot, materialized.path));
assert.equal(createHash("sha256").update(bytes).digest("hex"), source.sha256);
const root = await mkdtemp(join(tmpdir(), "agentloop-f22a16d1-pdf-"));
const database = new AppDatabase(join(root, "runtime.db"));
const skillRoot = events.find(e => e.type === "skill.directory.resolved" && e.data.name === "pdf").data.packageRoot;
const skills = new SkillService(database, { skillPackageRoots: [skillRoot], packageStoreRoot: join(root, "skills") });
await skills.refreshSkillDirectory();
const decisions = events.filter(e => e.type === "assistant.committed" && e.seq <= 318).map(e => e.data);
let executionCalls = 0, planningCalls = 0;
let uploadedId: string;
const rebind = value => JSON.parse(JSON.stringify(value).replaceAll(source.id, uploadedId));
const draft = events.find(e => e.seq === 74).data.privatePlanDraft;
const limits = { contextWindowTokens: 128000, maxOutputTokens: 16384 };
try {
  const runs = new RunService({ database, workspaceRoot: root, skills, allowDirectWorkspaceCommands: true, maxSteps: 12,
    assessmentMode: "auto_approve", promptLayout: "history-prefix-v1",
    plannerFactory: () => new ModelPlanner({ limits, complete: async () => {
      assert.equal(++planningCalls, 1, "the original complete file set must finish in round one");
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "captured-draft", name: "submit_outcome_plan", arguments: rebind(draft) }] };
    } }, { maxPlanningTurns: 1 }),
    modelFactory: () => ({ limits, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn",
        arguments: events.find(e => e.type === "conversation.turn.resolved").data }] };
      const decision = rebind(decisions[executionCalls++]);
      assert.ok(decision, "the captured first round already contains the complete task");
      return { content: decision.content, finishReason: decision.finishReason, toolCalls: decision.toolCalls };
    } }),
  });
  const uploaded = await runs.uploadSource("verification-owner", { originalName: source.originalName, mimeType: source.mimeType, content: bytes });
  uploadedId = uploaded.id;
  const run = await runs.executeConversation("verification-owner", "把文件平均拆成三份", { sourceIds: [uploadedId], allowDangerousTools: true });
  const trace = await runs.events("verification-owner", run.id);
  await writeFile(join(root, "events.json"), JSON.stringify(trace));
  assert.equal(run.status, "completed", JSON.stringify(trace.filter(e => /failed|rejected/.test(e.type))));
  assert.equal(planningCalls, 1); assert.equal(executionCalls, 8);
  assert.equal(trace.some(e => e.type === "round.next.started"), false);
  assert.equal(trace.some(e => e.type === "artifact.delivery_binding.unbound"), false);
  const state = await new CanonicalRunStateRepository(database).get(run.id);
  assert.equal(acceptedCanonicalDelivery(state.targets["pdf-split-3-parts"])!.artifacts!.length, 3);
  const reopenedDatabase = new AppDatabase(join(root, "runtime.db"));
  const reopenedRuns = new RunService({ database: reopenedDatabase, workspaceRoot: root, skills: new SkillService(reopenedDatabase),
    modelFactory: () => ({ limits, complete: async () => { throw new Error("Reopening delivered files must not execute another model request"); } }) });
  const host = new AgentLoopRuntimeRunPort(reopenedRuns);
  assert.equal((await host.get("verification-owner", run.id)).status, "completed");
  assert.equal((await host.roundHistory("verification-owner", run.id)).length, 1);
  assert.equal((await host.events("verification-owner", run.id)).some(e => e.type === "round.next.started"), false);
  const artifacts = await host.processArtifacts("verification-owner", run.id);
  assert.equal(artifacts.length, 3);
  for (const artifact of artifacts) {
    const download = await host.readProcessArtifact("verification-owner", run.id, artifact.id);
    assert.equal(createHash("sha256").update(download.content).digest("hex"), artifact.sha256);
    await writeFile(join(root, artifact.name), download.content);
  }
  await reopenedDatabase.close();
  console.log(JSON.stringify({ reopenedHostStatus: "completed", reopenedRoundCount: 1, runId: run.id, root, originalSourceSha256: source.sha256, status: run.status, planningCalls, executionCalls,
    toolCalls: trace.filter(e => e.type === "tool.completed").map(e => e.data.toolName), nextRoundCount: 0,
    targetStatus: state.targets["pdf-split-3-parts"].status, output: run.output,
    downloads: artifacts.map(a => ({ path: a.path, name: a.name, bytes: a.bytes, sha256: a.sha256, artifactId: a.id })),
    boundary: "Real original PDF, installed pdf Skill and original eight model responses; actual upload/materialization/Python split/three verifications/registration/persistence/Host reopen/downloads; isolated database and workspace; no provider requests" }, null, 2));
} finally { await database.close(); }
