import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile, unlink, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { runtimePersistence } from "../src/storage/runtime-records.ts";
import { FileRuntimeArchiveStore } from "../src/storage/runtime-record-maintenance.ts";
import { ArtifactRegistrationService } from "../src/runtime/artifact-registration.ts";
import { RuntimeArtifactQueryService } from "../src/runtime/runtime-artifact-query-service.ts";
import { createArtifactRegistrationTool } from "../src/tools/artifact-registration-tool.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { historyUpdates, SqlRuntimeHistoryStore } from "../src/storage/runtime-history.ts";
import { SqliteConnection } from "../src/storage/sqlite-connection.ts";
import { RuntimeHistoryView } from "../src/storage/runtime-history-view.ts";
import { WorkProductContext } from "../src/runtime/work-product-context.ts";
import { buildRuntimeDeliveryCandidate } from "../src/runtime/delivery-candidate.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor } from "./runtime-test-helpers.ts";

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "artifact-registration-"));
  const workspaceRoot = join(root, "workspace"); await mkdir(workspaceRoot);
  const database = new AppDatabase(join(root, "state.db")); await database.ready();
  const state = runtimePersistence(database);
  const archive = new FileRuntimeArchiveStore(join(root, "archive"));
  const service = new ArtifactRegistrationService(state, archive);
  const insertRun = async (id: string, owner = "owner", parent: string | null = null) => state.records.insert("runs", {
    id, owner_user_id: owner, conversation_id: null, parent_run_id: parent, depth: parent ? 1 : 0,
    allow_dangerous_tools: 0, model_key: null, status: "running", input: "Conversation answer only", output: null, error_code: null, created_at: 1, finished_at: null,
  });
  await insertRun("run");
  const run = async (owner: string, id: string) => {
    const row = (await state.records.find("runs", { id, owner_user_id: owner }))[0];
    if (!row) throw new Error("Unauthorized Run");
    return { id, ownerUserId: owner, createdAt: row.created_at };
  };
  const query = new RuntimeArtifactQueryService({ registrations: service, run, events: async () => [], canonicalState: async () => undefined, workspaceRoot: () => workspaceRoot });
  const tool = createArtifactRegistrationTool(service, async (owner, id) => { await run(owner, id); return { workspaceRoot }; });
  const grant = createCapabilityGrant({ actorUserId: "owner", runId: "run", depth: 0, workspaceRoot, allowedToolNames: ["register_artifacts"], allowedSkillIds: [] });
  const register = (files: { path: string; title?: string }[]) => tool.execute({ grant, signal: new AbortController().signal } as any, tool.parse({ files })) as Promise<any>;
  t.after(async () => { await database.close(); await rm(root, { recursive: true, force: true }); });
  return { root, workspaceRoot, state, database, archive, service, query, tool, grant, register, insertRun };
}

test("one target-free, Skill-free call publishes immutable versions with immediate authorized reads", async t => {
  const f = await fixture(t);
  await writeFile(join(f.workspaceRoot, "result.txt"), "original");
  await writeFile(join(f.workspaceRoot, "internal.json"), "{}");
  const receipt = await f.register([{ path: "@workspace/result.txt", title: "Full detail" }]);
  assert.equal(receipt.schema, "agentloop.artifactRegistration/v1");
  assert.doesNotMatch(JSON.stringify(receipt), /storageRef|storageKind|artifact-registration-/);
  const artifact = receipt.artifacts[0];
  assert.deepEqual(artifact.access, { runId: "run", artifactId: artifact.id });
  assert.equal(artifact.role, "process", "registration must not impersonate canonical acceptance");
  assert.equal(artifact.verification, undefined);
  assert.equal((await f.query.list("owner", "run")).length, 1, "unregistered internal file is not a delivery");
  assert.equal((await f.query.preview("owner", "run", artifact.id)).kind, "text");
  await writeFile(join(f.workspaceRoot, "result.txt"), "new version");
  const next = (await f.register([{ path: "result.txt" }])).artifacts[0];
  assert.notEqual(next.id, artifact.id);
  await unlink(join(f.workspaceRoot, "result.txt"));
  assert.equal((await f.query.read("owner", "run", artifact.id)).content.toString(), "original");
  assert.equal((await f.query.read("owner", "run", next.id)).content.toString(), "new version");
  const cold = new ArtifactRegistrationService(f.state, new FileRuntimeArchiveStore(join(f.root, "archive")));
  assert.equal((await cold.read((await cold.list("owner", "run"))[0]!)).toString(), "original");
  for (const status of ["failed", "cancelled", "completed"] as const) {
    await f.state.records.update("runs", { id: "run" }, () => ({ status }));
    assert.equal((await f.query.read("owner", "run", artifact.id)).content.toString(), "original");
  }
  await assert.rejects(f.query.read("other-owner", "run", artifact.id));
});

test("retries and concurrent duplicate batches are idempotent; failures expose no partial batch", async t => {
  const f = await fixture(t);
  await writeFile(join(f.workspaceRoot, "a.bin"), Buffer.from([1, 2, 3]));
  await writeFile(join(f.workspaceRoot, "b.bin"), "");
  const responses = await Promise.all(Array.from({ length: 8 }, () => f.register([{ path: "a.bin" }, { path: "b.bin" }])));
  assert.equal(new Set(responses.map(r => r.artifacts[0].id)).size, 1);
  assert.equal((await f.query.list("owner", "run")).length, 2);
  const empty = responses[0].artifacts[1];
  assert.equal(empty.bytes, 0); assert.equal(empty.previewable, false);
  assert.equal((await f.query.read("owner", "run", empty.id)).content.length, 0);
  await writeFile(join(f.workspaceRoot, "c.bin"), "c");
  await assert.rejects(f.register([{ path: "c.bin" }, { path: "missing.bin" }]));
  assert.equal((await f.query.list("owner", "run")).length, 2);
  let putCount = 0;
  const failing = new ArtifactRegistrationService(f.state, { get: key => f.archive.get(key), put: async (key, bytes, sha) => {
    if (++putCount === 2) throw new Error("storage unavailable"); await f.archive.put(key, bytes, sha);
  } });
  await writeFile(join(f.workspaceRoot, "d.bin"), "d");
  const input = { owner: "owner", runId: "run", workspaceRoot: f.workspaceRoot, files: [{ path: "c.bin" }, { path: "d.bin" }] };
  await assert.rejects(failing.register(input), /storage unavailable/);
  assert.equal((await f.query.list("owner", "run")).length, 2);
  await f.service.register(input); // orphan blob from crash/failure is reused safely
  assert.equal((await f.query.list("owner", "run")).length, 4);
});

test("path escape, symlink escape, scope forgery and extra ownership arguments are rejected", async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, "secret"), "private");
  await symlink(f.root, join(f.workspaceRoot, "escape"));
  for (const path of ["../secret", join(f.root, "secret"), "escape/secret", ".agentloop/private"]) await assert.rejects(f.register([{ path }]));
  assert.throws(() => f.tool.parse({ files: [{ path: "x" }], runId: "another" }));
  const registry = new ToolRegistry([f.tool]);
  const unavailable = registry.materialize({ ...f.grant, allowedToolNames: new Set() });
  assert.throws(() => unavailable.prepare({ id: "forged", name: "register_artifacts", arguments: { files: [{ path: "secret" }] } }));
  await assert.rejects(f.tool.execute({ grant: { ...f.grant, workspaceRoot: f.root } } as any, { files: [{ path: "secret" }] }));
  assert.deepEqual(await f.query.list("owner", "run"), []);
});

test("child registrations are atomically discoverable through the existing same-owner parent chain", async t => {
  const f = await fixture(t);
  await f.insertRun("child", "owner", "run"); await f.insertRun("unrelated"); await f.insertRun("other", "other-owner");
  await writeFile(join(f.workspaceRoot, "child.bin"), "child");
  const [artifact] = await f.service.register({ owner: "owner", runId: "child", workspaceRoot: f.workspaceRoot, files: [{ path: "child.bin" }] });
  const parent = (await f.query.list("owner", "run"))[0]!;
  assert.equal(parent.id, artifact!.id); assert.equal(parent.runId, "run"); assert.equal(parent.registration!.sourceRunId, "child");
  assert.equal((await f.query.read("owner", "run", parent.id)).content.toString(), "child");
  assert.deepEqual(await f.query.list("owner", "unrelated"), []);
  await assert.rejects(f.query.read("other-owner", "run", parent.id));
  await f.service.register({ owner: "owner", runId: "unrelated", workspaceRoot: f.workspaceRoot, files: [{ path: "child.bin" }] });
  assert.notEqual((await f.query.list("owner", "unrelated"))[0]!.id, parent.id);
});

test("durable registration history survives index delay, terminal failure and complete runtime eviction", async t => {
  const f = await fixture(t); await writeFile(join(f.workspaceRoot, "report.md"), "# original");
  const artifact = (await f.register([{ path: "report.md" }])).artifacts[0];
  const history = new SqlRuntimeHistoryStore({ namespace: "registrations", connect: async () => new SqliteConnection(":memory:") });
  t.after(() => history.close());
  const live = { get: async (owner: string, id: string) => {
    const row = (await f.state.records.find("runs", { id, owner_user_id: owner }))[0]!;
    return { id, ownerUserId: owner, status: row.status, createdAt: row.created_at };
  }, processArtifacts: (...args: [string, string]) => f.query.list(...args), readProcessArtifact: (...args: [string, string, string]) => f.query.read(...args) };
  const view = new RuntimeHistoryView(f.state, history, live as any, f.archive);
  assert.equal((await view.readProcessArtifact("owner", "run", artifact.id)).content.toString(), "# original");
  await f.state.records.update("runs", { id: "run" }, () => ({ status: "failed" }));
  assert.equal((await view.getRun("owner", "run")).run.status, "failed", "ZIP/status reads must not wait for the history index either");
  for (const row of await f.state.records.find("registered_artifacts", { run_id: "run" })) {
    const update = historyUpdates("registered_artifacts", "unused", undefined, row)[0]!;
    await history.writeBatch("registrations", [{ ...update, version: 1, updatedAt: 2 }]);
  }
  await history.writeBatch("registrations", [{ objectId: "run", kind: "runs", version: 1, updatedAt: 2, deleted: false,
    ownerId: "owner", conversationId: "", runId: "run", planId: "", payload: { id: "run", status: "failed", input: "answer", created_at: 1 } }]);
  await f.state.records.remove("runs", { id: "run" }); await rm(f.workspaceRoot, { recursive: true });
  assert.equal((await view.processArtifacts("owner", "run")).length, 1);
  assert.equal((await view.readProcessArtifact("owner", "run", artifact.id)).content.toString(), "# original");
  assert.equal((await view.previewProcessArtifact("owner", "run", artifact.id)).kind, "text");
  await assert.rejects(view.readProcessArtifact("other-owner", "run", artifact.id));
});

test("registration can support file-task assessment without binding or pretending content acceptance", async t => {
  const f = await fixture(t); await writeFile(join(f.workspaceRoot, "report.txt"), "Report");
  const receipt = await f.register([{ path: "report.txt" }]);
  const target = { targetId: "report", deliveryTargetId: "report", kind: "document", format: "txt", purpose: "Report" };
  const products = new WorkProductContext("run", { workspaceId: "workspace", goalId: "goal", deliveryTargets: [target] } as any);
  products.capture({ type: "tool.completed", data: { toolCallId: "register", toolName: "register_artifacts", result: JSON.stringify(receipt), isError: false } });
  const facts = products.derive();
  const candidate = buildRuntimeDeliveryCandidate({ output: "Report supplied", toolEvidence: [{ toolCallId: "register", toolName: "register_artifacts", result: JSON.stringify(receipt), isError: false }],
    deliveryTargets: [{ targetId: "report", surface: "workspace_artifact" }], artifactBindings: facts.semantics.deliveryTargets, artifactTargets: [target], artifactObservations: facts.observations });
  assert.equal(candidate.deliveryClaims[0]?.artifact?.registrationToolCallId, "register");
  assert.equal(candidate.deliveryClaims[0]?.artifact?.acceptanceToolCallId, "");
  assert.equal(candidate.deliveryReceipt, undefined, "registration must not forge content approval");
});

test("real RunService injects registration for a conversation-only leaf and persists after model failure", async t => {
  const f = await fixture(t);
  let calls = 0; let registeredRun: string | undefined;
  const runs = new RunService({ database: f.database, workspaceRoot: f.workspaceRoot, artifactArchiveStore: f.archive, skills: new SkillService(f.database),
    plannerFactory: () => ({ plan: async task => ({ goal: task.canonicalState.intent.userInput, selectedSkillIds: [], steps: [{ id: "answer", objective: "Answer using supplied data", dependencies: [], skillIds: [], requiredCapabilities: ["conversation_delivery"], successCriteria: [{ id: "answer", description: "Answer the user", source: "task" }] }] }) }),
    assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      registeredRun = request.runId;
      assert.ok(request.tools?.some(tool => tool.name === "register_artifacts"));
      if (++calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write", name: "computer_write_file", arguments: { path: "detail.csv", content: "organization,count\nA,35\n" } }] };
      if (calls === 2) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "register", name: "register_artifacts", arguments: { files: [{ path: "detail.csv" }] } }] };
      throw new Error("intentional model failure after delivery");
    } }), maxSteps: 4,
  });
  await runs.execute("owner", "Give the organization counts").catch(() => {});
  assert.ok(registeredRun);
  const artifacts = await runs.processArtifacts("owner", registeredRun!);
  assert.equal(artifacts.filter(item => item.registration).length, 1, JSON.stringify(await runs.events("owner", registeredRun!)));
  assert.equal((await runs.readProcessArtifact("owner", registeredRun!, artifacts[0]!.id)).content.toString(), "organization,count\nA,35\n");
  const events = await runs.events("owner", registeredRun!);
  assert.equal(events.some(event => event.data.toolName === "bind_delivery_target" || event.data.toolName === "verify_artifact_acceptance"), false);
});

test('an explicitly requested file completes through registration and independent semantic assessment', async t => {
  const f = await fixture(t); let turn = 0;
  const goal = 'Create a plain text report';
  const runs = new RunService({ database: f.database, workspaceRoot: f.workspaceRoot, artifactArchiveStore: f.archive,
    skills: new SkillService(f.database), enableGoalEvaluationContract: true,
    plannerFactory: () => ({ plan: async () => ({ goal, selectedSkillIds: [], steps: [{ id: 'report', objective: goal, dependencies: [], skillIds: [], targetIds: ['report'],
      requiredCapabilities: ['workspace_artifact_write'], successCriteria: [{ id: 'content', description: 'The report states organization A has 35 employees', source: 'task', verification: 'model_judged' }] }] }) }),
    assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith('conversation-turn:')) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'resolve', name: 'resolve_conversation_turn', arguments: {
        mode: 'execute', relation: 'new_goal', inputMode: 'none', effectiveGoal: goal, evidenceStrategy: 'none', sourceBinding: { mode: 'none', visibleDirectoryIds: [] }, userConstraints: [], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
        taskIntent: { schema: 'agentloop.conversationTaskIntent/v1', operation: 'analysis', requiresExecution: true, deliverables: [{ targetId: 'report', purpose: goal, expectedArtifactCount: 1, action: 'create', kind: 'document', format: 'txt', surface: 'workspace_artifact' }] },
      } }] };
      if (++turn === 1) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'write', name: 'computer_write_file', arguments: { path: 'report.txt', content: 'Organization A: 35 employees' } }] };
      if (turn === 2) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'register', name: 'register_artifacts', arguments: { files: [{ path: 'report.txt' }] } }] };
      const state = JSON.parse((await f.state.records.find('canonical_run_states', { run_id: request.runId }))[0]!.state_json);
      assert.notEqual(state.targets.report.status, 'accepted', 'file registration cannot accept the business target');
      const run = await runs.get('owner', request.runId);
      await rm(join(f.workspaceRoot, 'conversations', run.conversationId!, 'report.txt'), { force: true });
      return { content: 'The report states organization A has 35 employees.', finishReason: 'stop', toolCalls: [] };
    } }), maxSteps: 5,
  });
  const run = await runs.executeConversation('owner', goal, { allowDangerousTools: true });
  const events = await runs.events('owner', run.id);
  assert.equal(run.status, 'completed', JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
  assert.equal(events.some(e => ['bind_delivery_target', 'verify_artifact_acceptance'].includes(String(e.data.toolName))), false, JSON.stringify(events.filter(e => ['tool.completed','runtime.artifact_acceptance.scheduled'].includes(e.type))));
  const artifacts = await runs.processArtifacts('owner', run.id);
  assert.equal(artifacts.filter(item => item.registration).length, 1);
});

test('legacy convergence preserves the exact historical archive descriptor and download identity', async t => {
  const f = await fixture(t); await writeFile(join(f.workspaceRoot, 'old.txt'), 'legacy');
  const { createHash } = await import('node:crypto');
  const sha256 = createHash('sha256').update('legacy').digest('hex');
  const legacy = { runId: 'run', id: 'old-id', path: 'old.txt', name: 'old.txt', bytes: 6, sha256, mimeType: 'text/plain; charset=utf-8', role: 'final' as const,
    sourceTool: 'computer_write_file' as const, previewable: true,
    verification: { file: 'verified' as const, result: 'accepted' as const, delivery: 'committed' as const, targetIds: ['report'], limitations: [] } };
  const oldDescriptor = { ...legacy, type: legacy.mimeType, storageKind: 'archive', storageRef: `artifacts/${sha256}.bin` };
  await f.service.register({ owner: 'owner', runId: 'run', workspaceRoot: f.workspaceRoot, files: [{ path: 'old.txt' }], legacy: [legacy] });
  const row = (await f.state.records.find('registered_artifacts', { run_id: 'run' }))[0]!;
  const update = historyUpdates('registered_artifacts', 'unused', undefined, row)[0]!;
  assert.deepEqual(update.payload, oldDescriptor);
  assert.equal(update.objectId, `artifact:run:old-id:${sha256}`);
  assert.equal((await f.query.read('owner', 'run', 'old-id')).content.toString(), 'legacy');
});

test('history preserves separate child ownership when registered path and digest are identical', async t => {
  const f = await fixture(t); await writeFile(join(f.workspaceRoot, 'shared.bin'), 'same');
  for (const id of ['child-a', 'child-b']) {
    await f.insertRun(id, 'owner', 'run');
    await f.service.register({ owner: 'owner', runId: id, workspaceRoot: f.workspaceRoot, files: [{ path: 'shared.bin' }] });
  }
  const { reconstructHistoryArtifacts } = await import('../src/storage/history-artifacts.ts');
  const rows = (await f.state.records.find('registered_artifacts', { run_id: 'run' })).map(row => ({
    object_id: row.artifact_id, kind: 'artifacts', run_id: 'run', plan_id: '', payload: JSON.parse(row.descriptor_json),
  }));
  const reconstructed = reconstructHistoryArtifacts(rows, 'run');
  assert.equal(reconstructed.artifacts.length, 2);
  assert.equal(reconstructed.artifactConflicts.length, 0);
});
