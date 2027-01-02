import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import { AppDatabase, RedisRuntimeRecords, RuntimeRedisClient, runtimePersistence, removeSkillPackage, type ModelAdapter, type ModelInvocation } from "@zhujun/agentloop";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import type { AgentModule } from "../src/platform/agent-module.ts";

import { model } from "./fixtures/platform-synthetic-model.ts";

for (const storage of ["sqlite", ...(process.env.AGENTLOOP_TEST_REDIS_URL ? ["redis"] : [])])
test(`${storage} Host preserves a required user decision and current protocol when reopened`, async () => {
  const root = await mkdtemp(join(tmpdir(), "host-waiting-input-")), db = new AppDatabase(":memory:");
  const state = storage === "redis"
    ? await RedisRuntimeRecords.open(new RuntimeRedisClient(process.env.AGENTLOOP_TEST_REDIS_URL!), { prefix: `host-input:{${createHash("sha256").update(root).digest("hex")}}` })
    : runtimePersistence(db);
  const binding = { agentId: "input-agent", releaseId: "r1", runtimeId: "input-host", storageDomainId: "input-domain", protocolVersion: 2 as const };
  let resolverCalls = 0;
  const adapter: ModelAdapter = { limits: model.limits, complete: async input => {
    const intentControl = input.tools.find(tool => tool.name === "submit_first_decision" || tool.name === "resolve_conversation_turn");
    if (intentControl && ++resolverCalls === 1) return {
      content: "", finishReason: "tool_calls", toolCalls: [{ id: "question", name: intentControl.name === "submit_first_decision" ? intentControl.name : "clarify_goal", arguments: {
        subject: "确认开始", question: "现在开始问候吗？",
        rationale: "用户要求先确认再开始。", responseFormat: { acceptLabel: "开始问候", rejectLabel: "取消" },
      } }],
    };
    return model.complete(input);
  } };
  const create = () => createAgentRuntime({ runtimeId: binding.runtimeId, state, catalogue: db, namespace: "host-input",
    workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
    skillOptions: { skillDirectories: [], packageStoreRoot: join(root, "skills") },
    runOptions: { modelFactory: () => adapter, modelKeys: ["fixture"], requireExplicitModel: true },
    // Reconciliation uses hot Run records, independently of SQL history export.
    ...(storage === "redis" ? { historyConfig: { url: "postgresql://127.0.0.1:1/unavailable", timeoutMs: 30 } } : {}),
    maxConcurrentRuns: 1, attachmentToken: "unused", resourceImporter: () => ({ importForRun: async () => [] }),
    module: { manifest: { schema: "agentloop.agentManifest/v1", agentId: binding.agentId, displayName: "Input Agent", description: "Input boundary", capabilities: [] }, prepare: () => ({}) },
    deployment: { ...binding, endpoint: "http://fixture", serviceTokenEnv: "FIXTURE", modelKeys: ["fixture"], capabilities: [] },
    release: { schema: "agentloop.agentRelease/v1", agentId: binding.agentId, releaseId: "r1", module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "none", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] },
    authorize: async () => {},
  });
  let runtime: Awaited<ReturnType<typeof create>> | undefined;
  try {
    runtime = await create();
    assert.equal(runtime.executorVerification.executorId, binding.runtimeId);
    assert.equal(runtime.executorVerification.backend, "sandbox");
    assert.deepEqual(runtime.runs.executorBinding, { id: binding.runtimeId, backend: "sandbox" });
    await runtime.history.worker?.close();
    const question = (id: string) => ({ schema: "agentloop.runtimeDispatch/v2" as const, binding,
      subject: { tenantId: "tenant", userId: "user" }, assignmentId: `${id}-assignment`, dispatchKey: `${id}-dispatch`,
      conversationId: `${id}-conversation`, input: "先问我是否开始，再给我一句问候。", allowDangerousTools: false, requestedModelKey: "fixture", resourceRefs: [] });
    const accepted = await runtime.host.dispatch(question("question"));
    await runtime.runs.whenRunIdle(accepted.remoteRunId);
    const owner = (await state.records.find("runs", { id: accepted.remoteRunId }))[0]!.owner_user_id;
    const request = await runtime.host.currentHumanLoop(accepted.remoteRunId); assert.ok(request);
    assert.equal(await runtime.canRetire(), false);
    assert.equal(await runtime.runs.reconcileInterruptedRuns(await runtime.ledger.ownedRunIds()), 0);
    assert.equal((await runtime.runs.get(owner, accepted.remoteRunId)).status, "running");
    // Restart the composition root with its durable HIL and executor ledger.
    await runtime.runs.closeRunEvents(); await runtime.maintenance.close(); await runtime.history.close();
    // Real startup ledger can contain both terminal and interrupted retired Runs.
    for (const id of ["retired-live", "retired-finished"]) {
      await state.records.insert("runs", { id, owner_user_id: owner, depth: 0, allow_dangerous_tools: 0, input: "old development request",
        output: "old evidence", status: id === "retired-live" ? "running" : "completed", created_at: 1 });
      await state.records.insert("runtime_executors", { remote_run_id: id, runtime_id: binding.runtimeId, dispatch_key: id, owner_user_id: owner, accepted_at: 1 });
    }
    runtime = await create();
    await runtime.history.worker?.close();
    assert.equal((await runtime.runs.get(owner, "retired-live")).status, "failed");
    assert.equal((await state.records.find("runs", { id: "retired-live" }))[0].error_code, "RETIRED_EXECUTION_PROTOCOL");
    assert.equal((await runtime.runs.get(owner, "retired-live")).output, "old evidence");
    assert.equal((await runtime.runs.get(owner, "retired-finished")).status, "completed");
    assert.equal(await runtime.ledger.activeRunCount(), 0); // HIL releases its slot; retired work also holds none.
    assert.equal((await runtime.host.currentHumanLoop(accepted.remoteRunId))?.id, request.id);
    assert.equal((await runtime.runs.get(owner, accepted.remoteRunId)).status, "running");
    assert.equal(await runtime.runs.reconcileInterruptedRuns(await runtime.ledger.ownedRunIds()), 0);
    await runtime.host.respondHumanLoop(accepted.remoteRunId, request.id, { value: true, expectedRevision: request.revision });
    await runtime.runs.whenRunIdle(accepted.remoteRunId);
    assert.equal((await runtime.runs.get(owner, accepted.remoteRunId)).status, "completed");
    const canonical = (await state.records.find("canonical_run_states", { run_id: accepted.remoteRunId }))[0];
    assert.equal(JSON.parse(canonical.state_json).executionProtocol.planningDraft, "v2");
    const events = await runtime.runs.events(owner, accepted.remoteRunId);
    assert.ok(!events.some(event => ["action.interrupted", "run.failed", "run.checkpoint_created"].includes(event.type)));
    assert.equal((await state.records.find("runs")).length, 3);

    // Cancelling while a question is pending leaves its original request in history.
    resolverCalls = 0;
    const { remoteRunId } = await runtime.host.dispatch(question("cancel"));
    await runtime.runs.whenRunIdle(remoteRunId);
    const pending = await runtime.host.currentHumanLoop(remoteRunId);
    assert.ok(pending);
    runtime.drain();
    assert.equal(await runtime.canRetire(), false);
    assert.equal((await runtime.host.cancelRun(remoteRunId)).status, "cancelled");
    assert.equal(await runtime.host.currentHumanLoop(remoteRunId), undefined);
    assert.equal(await runtime.canRetire(), true, "a terminal Run has no answerable question");
    assert.ok((await runtime.runs.humanLoopHistory(owner, remoteRunId)).some(item => item.id === pending.id));
    await runtime.close();
    runtime = undefined;
  } finally {
    await runtime?.runs.closeRunEvents(); await runtime?.maintenance.close(); await runtime?.history.close();
    if (storage === "redis") await (state as RedisRuntimeRecords).close();
    await db.close(); await rm(root, { recursive: true, force: true });
  }
});

test("public factory assembles a third module on the real Kernel, isolates tenant actors and drains", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-platform-factory-")); const db = new AppDatabase(":memory:");
  const binding = { agentId: "third-module", releaseId: "r1", runtimeId: "third-host", storageDomainId: "private-domain", protocolVersion: 2 as const };
  let prepares = 0;
  const module: AgentModule = { manifest: { schema: "agentloop.agentManifest/v1", agentId: binding.agentId, displayName: "Synthetic third", description: "Synthetic test", capabilities: [] },
    prepare: () => { prepares++; return { runOptions: { systemPrompt: "Reply to synthetic fixtures truthfully." } }; } };
  const runtime = await createAgentRuntime({ runtimeId: binding.runtimeId, state: runtimePersistence(db), catalogue: db, namespace: "fixture", workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
    skillOptions: { skillDirectories: [], packageStoreRoot: join(root, "skills") }, runOptions: { modelFactory: () => model, modelKeys: ["fixture"], requireExplicitModel: true, promptLayout: "history-prefix-v1" }, maxConcurrentRuns: 2, attachmentToken: "fixture-unused", module, deployment: { ...binding, endpoint: "http://fixture", serviceTokenEnv: "FIXTURE_TOKEN", modelKeys: ["fixture"], capabilities: [] },
    release: { schema: "agentloop.agentRelease/v1", agentId: binding.agentId, releaseId: "r1", module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "none", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] }, authorize: async () => {}, resourceImporter: () => ({ importForRun: async () => [] }),
  });
  try {
    assert.equal(prepares, 1);
    const envelope = (tenantId: string, id: string) => ({ schema: "agentloop.runtimeDispatch/v2" as const, binding, subject: { tenantId, userId: "same-user" }, assignmentId: id, dispatchKey: id, conversationId: id, input: "Hello", allowDangerousTools: false, requestedModelKey: "fixture", resourceRefs: [] });
    const [a, b] = await Promise.all([runtime.host.dispatch(envelope("tenant-a", "a")), runtime.host.dispatch(envelope("tenant-b", "b"))]);
    assert.notEqual(a.remoteRunId, b.remoteRunId);
    const state = runtimePersistence(db);
    let rows = await state.records.find("runs");
    for (let i = 0; i < 100 && rows.some(r => r.status === "running"); i++) { await new Promise(resolve => setTimeout(resolve, 20)); rows = await state.records.find("runs"); }
    assert.equal(rows.length, 2); assert.notEqual(rows[0].owner_user_id, rows[1].owner_user_id);
    assert.ok(rows.every(r => r.status === "completed"), JSON.stringify(rows.map(r => ({ status: r.status, error: r.error_code }))));
    assert.equal((await runtime.host.getRun(a.remoteRunId)).output, "Synthetic greeting.");
    assert.equal(await runtime.canRetire(), true);
    await state.records.insert("run_checkpoints", { id: "pending-checkpoint", run_id: a.remoteRunId, reason: "execution_authority_lost", snapshot_json: "{}", created_at: Date.now() });
    assert.equal(await runtime.canRetire(), false);
    await assert.rejects(runtime.close(), /runtime_not_drained/);
    await state.records.update("run_checkpoints", { id: "pending-checkpoint" }, () => ({ consumed_at: Date.now() }));
    assert.equal(await runtime.canRetire(), true);
    runtime.drain(); await assert.rejects(runtime.host.dispatch(envelope("tenant-a", "c")), /runtime_draining/);
  } finally { await runtime.close(); await db.close(); await rm(root, { recursive: true, force: true }); }
});


test("Agent creation unites Host kernel Skills and module Skills and derives the authorization inventory from actual loading", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-catalog-runtime-"));
  const db = new AppDatabase(":memory:");
  const packageRoot = join(root, "packages");
  const writeSkill = async (parent: string, name: string) => {
    await mkdir(join(root, parent, name), { recursive: true });
    await writeFile(join(root, parent, name, "SKILL.md"), `---\nname: ${name}\ndescription: Synthetic ${name} capability\n---\nPrivate instructions never included in the public inventory.\n`);
    return join(root, parent, name);
  };
  const core = await writeSkill("kernel", "core-skill"), business = await writeSkill("business", "business-skill"), explicit = await writeSkill("explicit", "explicit-skill");
  const binding = { agentId: "third-module", releaseId: "r1", runtimeId: "catalog-host", storageDomainId: "private", protocolVersion: 2 as const };
  const module: AgentModule = {
    manifest: { schema: "agentloop.agentManifest/v1", agentId: "third-module", displayName: "Synthetic", description: "Synthetic", capabilities: [] },
    prepare: () => ({ skillOptions: { skillDirectories: [join(root, "business"), join(root, "kernel")], skillPackageRoots: [explicit] } }),
  };
  let runtime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined;
  try {
    runtime = await createAgentRuntime({ runtimeId: binding.runtimeId, state: runtimePersistence(db), catalogue: db, namespace: "fixture", workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
      // Host contributes kernel Skills; the module must extend this set without overwriting it.
      skillOptions: { skillDirectories: [join(root, "kernel")], packageStoreRoot: packageRoot },
      runOptions: { modelFactory: () => model, modelKeys: ["fixture"], requireExplicitModel: true, promptLayout: "stable-prefix-v1" },
      maxConcurrentRuns: 1, attachmentToken: "fixture-unused", module,
      deployment: { ...binding, endpoint: "http://fixture", serviceTokenEnv: "FIXTURE_TOKEN", modelKeys: ["fixture"], capabilities: [] },
      release: { schema: "agentloop.agentRelease/v1", agentId: binding.agentId, releaseId: "r1", module: { specifier: "synthetic", sha256: "1".repeat(64) }, kernel: "fixture", skills: "fixture", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] },
      authorize: async () => {}, resourceImporter: () => ({ importForRun: async () => [] }),
    });
    assert.deepEqual(runtime.skillCatalog.map(skill => skill.name), ["business-skill", "core-skill", "explicit-skill"]);
    assert.deepEqual(runtime.skillCatalog.map(skill => skill.name), runtime.skills.discovered().map(skill => skill.name).sort());
    assert.ok(!JSON.stringify(runtime.skillCatalog).includes(root));
    assert.ok(!JSON.stringify(runtime.skillCatalog).includes("Private instructions"));
    assert.deepEqual(runtime.skillSync.diagnostics, []);
  } finally {
    await runtime?.close(); await db.close();
    for (const name of await readdir(join(packageRoot, "discovered")).catch(() => [])) await removeSkillPackage(join(packageRoot, "discovered", name));
    await rm(root, { recursive: true, force: true });
  }
});
