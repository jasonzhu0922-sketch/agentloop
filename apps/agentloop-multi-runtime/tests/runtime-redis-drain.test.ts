import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppDatabase, RedisRuntimeRecords, RuntimeRedisClient } from "@zhujun/agentloop";
import { redisResponseProxy } from "../../../packages/agentloop/tests/fixtures/redis-response-proxy.ts";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import { model } from "./fixtures/platform-synthetic-model.ts";

test("Redis Host drain recovers after transport timeout while preserving checkpoint and admission contracts", { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "host-redis-drain-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reservation = createServer();
  await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const redis = spawn("redis-server", ["--bind", "127.0.0.1", "--port", String(port), "--dir", root,
    "--appendonly", "yes", "--appendfsync", "always", "--maxmemory-policy", "noeviction", "--save", ""], { stdio: ["ignore", "pipe", "pipe"] });
  // Teardown below runs before removal of the temporary AOF directory.
  let proxy: Awaited<ReturnType<typeof redisResponseProxy>> | undefined;
  let state: RedisRuntimeRecords | undefined;
  let runtime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined;
  const catalogue = new AppDatabase(":memory:");
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Temporary Redis did not start")), 5000);
      redis.once("error", error => { clearTimeout(timer); reject(error); });
      redis.once("exit", code => { clearTimeout(timer); reject(new Error(`Temporary Redis exited: ${code}`)); });
      redis.stdout.on("data", data => { if (String(data).includes("Ready to accept connections")) { clearTimeout(timer); resolve(); } });
    });
    proxy = await redisResponseProxy(`redis://127.0.0.1:${port}`);
    let loseRead = false;
    const wire = new RuntimeRedisClient(proxy.url, 300);
    state = await RedisRuntimeRecords.open({
      async sendCommand(args) {
        // Arm at the actual drain read, so a background maintenance request
        // cannot consume the injected response loss first.
        if (loseRead && args[0] === "EVAL") { loseRead = false; proxy!.dropNextReply(); }
        return await wire.sendCommand(args);
      }, close: () => wire.close(),
    }, { prefix: "host-drain:{test}" });
    runtime = await createAgentRuntime({ runtimeId: "general-01", state, catalogue, namespace: "host-drain", workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
      skillOptions: { skillDirectories: [], packageStoreRoot: join(root, "skills") },
      runOptions: { modelFactory: () => model, modelKeys: ["fixture"], requireExplicitModel: true },
      // Drain and hot Run state must work independently of the history sink.
      historyConfig: { url: "postgresql://127.0.0.1:1/unavailable", timeoutMs: 30 },
      maxConcurrentRuns: 2, attachmentToken: "fixture-unused", resourceImporter: () => ({ importForRun: async () => [] }),
    });
    // Stop background work to target the drain read deterministically. SQL
    // history projection is outside this transport recovery regression.
    await runtime.maintenance.close(); await runtime.history.worker?.close();
    const envelope = { schema: "agentloop.runtimeDispatch/v1" as const, assignmentId: "a", dispatchKey: "a", subject: { tenantId: "tenant", userId: "owner" },
      conversationId: "conversation", input: "Hello", requestedModelKey: "fixture", allowDangerousTools: false, resourceRefs: [] };
    const accepted = await runtime.host.dispatch(envelope);
    await runtime.runs.whenRunIdle(accepted.remoteRunId);
    const owner = (await state.records.find("runs", { id: accepted.remoteRunId }))[0].owner_user_id;
    assert.equal((await runtime.runs.get(owner, accepted.remoteRunId)).status, "completed");
    assert.equal(await runtime.canRetire(), true);
    await state.records.insert("run_checkpoints", { id: "checkpoint", run_id: accepted.remoteRunId, reason: "execution_authority_lost", snapshot_json: "{}", created_at: Date.now() });
    runtime.drain();
    loseRead = true;
    await assert.rejects(runtime.canRetire(), /Runtime Redis command timed out/);
    assert.equal(await runtime.canRetire(), false, "reconnection must not lose an unconsumed checkpoint");
    await assert.rejects(runtime.close(), /runtime_not_drained/);
    assert.deepEqual(await runtime.host.dispatch(envelope), accepted, "retry of an accepted dispatch keeps its identity");
    await assert.rejects(runtime.host.dispatch({ ...envelope, assignmentId: "b", dispatchKey: "b" }), /runtime_draining/);
    await state.records.update("run_checkpoints", { id: "checkpoint" }, () => ({ consumed_at: Date.now() }));
    assert.equal(await runtime.canRetire(), true);
    assert.equal((await runtime.runs.get(owner, accepted.remoteRunId)).output, "Synthetic greeting.");
    assert.equal(proxy.connections(), 2); assert.ok(proxy.dropped() > 0);
    await runtime.close(); runtime = undefined;
  } finally {
    await runtime?.runs.closeRunEvents(); await runtime?.maintenance.close(); await runtime?.history.close();
    await state?.close(); await proxy?.close(); await catalogue.close();
    if (redis.exitCode === null) { redis.kill("SIGTERM"); await new Promise(resolve => redis.once("exit", resolve)); }
  }
});
