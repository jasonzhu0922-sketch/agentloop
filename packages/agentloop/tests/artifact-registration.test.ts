import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile, unlink, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { runtimePersistence } from "../src/storage/runtime-records.ts";
import { FileRuntimeArchiveStore } from "../src/storage/runtime-record-maintenance.ts";
import { ArtifactCheckError, ArtifactRegistrationService } from "../src/runtime/artifact-registration.ts";
import { badRequest } from "../src/shared/errors.ts";
import { RuntimeArtifactQueryService } from "../src/runtime/runtime-artifact-query-service.ts";
import { createArtifactRegistrationTool } from "../src/tools/artifact-registration-tool.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { historyUpdates, SqlRuntimeHistoryStore } from "../src/storage/runtime-history.ts";
import { SqliteConnection } from "../src/storage/sqlite-connection.ts";
import { RuntimeHistoryView } from "../src/storage/runtime-history-view.ts";
import { WorkProductContext } from "../src/runtime/work-product-context.ts";
import { buildRuntimeDeliveryCandidate } from "../src/runtime/delivery-candidate.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor } from "./runtime-test-helpers.ts";

async function fixture(t: test.TestContext, check?: import("../src/runtime/artifact-registration.ts").ArtifactCheck) {
  const root = await mkdtemp(join(tmpdir(), "artifact-registration-"));
  const workspaceRoot = join(root, "workspace"); await mkdir(workspaceRoot);
  const database = new AppDatabase(join(root, "state.db")); await database.ready();
  const state = runtimePersistence(database);
  const archive = new FileRuntimeArchiveStore(join(root, "archive"));
  const service = new ArtifactRegistrationService(state, archive, Date.now, check);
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

test("application checks inspect the exact pinned snapshot and reject a whole batch before publication", async t => {
  const f = await fixture(t, async candidate => {
    if (candidate.path === "rows.csv") {
      Object.assign(candidate, { path: "other.txt", bytes: 0, sha256: "0".repeat(64) });
      throw badRequest("missing column");
    }
    if (candidate.path !== "demo.txt") return;
    assert.equal(candidate.sha256, createHash("sha256").update("original").digest("hex"));
    await assert.rejects(candidate.readCompanion("../escape"));
    const check = await candidate.readCompanion(".test");
    if (!check) throw Error("missing test");
    assert.equal(Buffer.from(check).toString(), "ok");
    candidate.content.fill(0);
    await writeFile(join(f.workspaceRoot, candidate.path), "changed");
  });
  await writeFile(join(f.workspaceRoot, "other.txt"), "ok");
  await writeFile(join(f.workspaceRoot, "rows.csv"), "id\n1");
  await assert.rejects(f.register([{ path: "other.txt" }, { path: "rows.csv" }]), error => {
    assert.ok(error instanceof ArtifactCheckError);
    assert.equal(error.message, "missing column");
    assert.deepEqual(error.version, { path: "rows.csv", bytes: 4, sha256: createHash("sha256").update("id\n1").digest("hex") });
    return true;
  });
  await writeFile(join(f.workspaceRoot, "demo.txt"), "original");
  await assert.rejects(f.register([{ path: "other.txt" }, { path: "demo.txt" }]), /missing test/);
  assert.deepEqual(await f.service.list("owner", "run"), []);
  await writeFile(join(f.workspaceRoot, "demo.txt.test"), "ok");
  await f.register([{ path: "demo.txt" }]);
  const [result] = await f.service.list("owner", "run");
  assert.equal((await f.service.read(result)).toString(), "original");
});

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

test("real RunService injects registration for an admitted file-producing leaf and persists after model failure", async t => {
  const f = await fixture(t);
  let calls = 0; let registeredRun: string | undefined;
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database: f.database, workspaceRoot: f.workspaceRoot, artifactArchiveStore: f.archive, skills: new SkillService(f.database),
    compiledPlan: () => ({ plan: async task => ({ goal: task.canonicalState.intent.userInput, selectedSkillIds: [], steps: [{ id: "answer", objective: "Save the supplied counts", dependencies: [], skillIds: [], targetIds: ["counts"], requiredCapabilities: ["workspace_artifact_write"], successCriteria: [{ id: "answer", description: "Answer the user", source: "task" }] }] }) }),
    assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
        mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: "Save the organization counts as CSV", evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        taskIntent: { fileRequests: [{ targetId: "counts", purpose: "Organization counts", requestQuote: "Save the organization counts as CSV", kind: "spreadsheet", format: "csv" }] },
      } }] };
      registeredRun = request.runId;
      assert.ok(request.tools?.some(tool => tool.name === "register_artifacts"));
      if (++calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write", name: "computer_write_file", arguments: { path: "detail.csv", content: "organization,count\nA,35\n" } }] };
      if (calls === 2) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "register", name: "register_artifacts", arguments: { files: [{ path: "detail.csv" }] } }] };
      throw new Error("intentional model failure after delivery");
    } }), maxSteps: 4,
  });
  await runs.executeConversation("owner", "Save the organization counts as CSV").catch(() => {});
  assert.ok(registeredRun);
  const artifacts = await runs.processArtifacts("owner", registeredRun!);
  assert.equal(artifacts.filter(item => item.registration).length, 1, JSON.stringify(await runs.events("owner", registeredRun!)));
  assert.equal((await runs.readProcessArtifact("owner", registeredRun!, artifacts[0]!.id)).content.toString(), "organization,count\nA,35\n");
  const events = await runs.events("owner", registeredRun!);
  assert.equal(events.some(event => event.data.toolName === "bind_delivery_target" || event.data.toolName === "verify_artifact_acceptance"), false);
});

for (const fixed of [false, true]) for (const assessmentMode of ["auto_approve", "advisory"] as const)
test(`Skill workflow can register selected files without a canonical file target (fixed=${fixed}, ${assessmentMode})`, async t => {
  const f = await fixture(t);
  const skills = new SkillService(f.database);
  const skill = await skills.create("owner", { name: "count-analysis", description: "Analyze supplied counts and retain the detailed breakdown.",
    instructions: "Write the detailed breakdown to report.txt, register that selected file with register_artifacts, then summarize the supplied counts. Reuse an existing successful registration receipt." });
  const goal = "Analyze the supplied counts: organization A has 35 employees.";
  let turns = 0;
  let afterRegistration: ModelInvocation | undefined;
  const call = (name: string, args: unknown) => ({ content: "", finishReason: "tool_calls" as const,
    toolCalls: [{ id: name === "register_artifacts" ? "skill-register" : name + turns, name, arguments: args }] });
  const runs = withPlanFixture({ decisions: fixed ? { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY } : testDecisions,
    database: f.database, workspaceRoot: f.workspaceRoot, artifactArchiveStore: f.archive, skills, assessmentMode,
    ...(fixed ? { compiledPlan: () => ({ plan: async () => ({ goal, selectedSkillIds: [skill.id], steps: [{
      id: "analysis", objective: goal, targetIds: ["answer"], dependencies: [], skillIds: [skill.id],
      requiredCapabilities: [], successCriteria: [],
    }] }) }) } : {}),
    assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) return fixed
        ? call("resolve_conversation_turn", { mode: "execute", effectiveGoal: goal,
          taskIntent: { fileRequests: [], operation: "analysis" }, evidenceStrategy: "none" })
        : call("submit_first_decision", conversationDecisionArguments(request, { skillIds: [skill.id], capabilityIds: [],
          taskIntent: { fileRequests: [], operation: "analysis" }, evidenceStrategy: "none" }));
      if (request.tools.some(tool => tool.name === "select_methods")) throw Error("Selected methods must be inherited");
      turns++;
      assert.ok(request.tools.some(tool => tool.name === "register_artifacts"), "registration is available before and after Skill loading without a file target");
      if (turns === 1) return call("computer_write_file", { path: "report.txt", content: "Organization A: 35 employees" });
      if (turns === 2) return call("register_artifacts", { files: [{ path: "report.txt" }] });
      assert.equal(turns, 3);
      afterRegistration = request;
      const message = request.messages.find(item => item.role === "tool" && item.name === "register_artifacts");
      assert.ok(message, "actual registration receipt is available for delivery");
      const receipt = JSON.parse(message.content);
      return { content: "Organization A has 35 employees. Breakdown: " + receipt.artifacts[0].artifactRef,
        finishReason: "stop", toolCalls: [] };
    } }),
  });
  t.after(() => runs.closeRunEvents());
  const started = await runs.startConversation("owner", goal, { allowDangerousTools: true });
  await runs.whenRunIdle(started.id);
  const run = await runs.get("owner", started.id);
  const events = await runs.events("owner", started.id);
  assert.equal(run.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type)).slice(-4)));
  assert.equal(turns, 3);
  assert.ok(events.some(e => e.type === "tool.completed" && e.data.toolName === "load_skill"));
  assert.equal(events.filter(e => e.type === "tool.result_committed" && e.data.toolName === "register_artifacts").length, 1);
  assert.equal(events.some(e => e.data.toolName === "verify_artifact_acceptance"), false);
  const state = await new CanonicalRunStateRepository(f.database).get(started.id);
  assert.deepEqual(Object.keys(state.targets), ["answer"], "registration never invents a user file obligation");
  assert.equal(state.targets.answer!.surface, "conversation");
  const artifacts = await runs.processArtifacts("owner", started.id);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0]!.role, "process", "registration does not grant canonical acceptance");
  assert.equal((await runs.readProcessArtifact("owner", started.id, artifacts[0]!.id)).content.toString(), "Organization A: 35 employees");
  await assert.rejects(runs.readProcessArtifact("other-owner", started.id, artifacts[0]!.id));
  assert.ok(afterRegistration);
  await assertRegistrationWire(t, afterRegistration, "skill-register");
});

test("a changed member prevents automatic registration of the whole batch, including equal-length replacements", async t => {
  const f = await fixture(t);
  const files = [{ path: "one.txt" }, { path: "two.txt" }];
  const expectedArtifactVersions = files.map(({ path }) => ({
    path, sha256: createHash("sha256").update("original").digest("hex"), bytes: 8,
  }));
  await writeFile(join(f.workspaceRoot, files[0]!.path), "original");
  await writeFile(join(f.workspaceRoot, files[1]!.path), "replaced");
  assert.throws(() => f.tool.parse({ files, expectedArtifactVersions }));
  await assert.rejects(f.tool.execute({ grant: f.grant, expectedArtifactVersions }, f.tool.parse({ files })), /version changed/);
  assert.deepEqual(await f.service.list("owner", "run"), []);
  await f.register([files[1]!]);
  await writeFile(join(f.workspaceRoot, files[1]!.path), "original");
  await f.tool.execute({ grant: f.grant, expectedArtifactVersions }, f.tool.parse({ files }));
  assert.deepEqual((await f.service.list("owner", "run")).map(file => file.path).sort(), ["one.txt", "two.txt", "two.txt"]);
});

for (const mode of ["manual", "automatic", "inspect", "denied", "changed", "alternatives", "versions"] as const)
test(`explicitly requested file with independent semantic assessment (${mode})`, async t => {
  const f = await fixture(t); let turn = 0;
  const goal = 'Create a plain text report';
  const automatic = mode === "automatic" || mode === "inspect";
  const fallback = mode === "denied" || mode === "changed";
  let policyCalls = 0;
  let fallbackReceipt: string | undefined;
  let registeredRequest: ModelInvocation | undefined;
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, assessmentMode: "advisory", database: f.database, workspaceRoot: f.workspaceRoot, artifactArchiveStore: f.archive,
    skills: new SkillService(f.database),
    stepCandidateControl: mode !== "manual",
    toolExecutionPlugins: [{ id: "test.registration", version: "1", evaluate: async ({ tool, context }) => {
      if (tool.name === "register_artifacts" && ++policyCalls === 1) {
        if (mode === "denied") return { decision: "deny", code: "REVOKED", reason: "Registration denied" };
        if (mode === "changed") await writeFile(join(context.grant.workspaceRoot!, "report.txt"), "Organization A: 36 employees");
      }
      return { decision: "allow" };
    } }],
    compiledPlan: () => ({ plan: async () => ({ goal, selectedSkillIds: [], steps: [{ id: 'report', objective: goal, dependencies: [], skillIds: [], targetIds: ['report'],
      requiredCapabilities: ['workspace_artifact_write'], successCriteria: [{ id: 'content', description: 'The report states organization A has 35 employees', source: 'task', verification: 'model_judged' }] }] }) }),
    assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith('conversation-turn:')) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'resolve', name: 'resolve_conversation_turn', arguments: {
        mode: 'execute', relation: 'new_goal', inputs: [], effectiveGoal: goal, evidenceStrategy: 'none', userConstraints: [], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
        taskIntent: { fileRequests: [{ targetId: 'report', purpose: goal, requestQuote: goal, kind: 'document', format: 'txt' }] },
      } }] };
      turn++;
      if (mode === "versions" && turn === 1) {
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "first", name: "computer_write_file",
          arguments: { path: "report.txt", content: "first version" } }] };
      }
      if (turn === 1 || mode === "versions" && turn === 2) {
        const write = (id: string, path: string, content: string, overwrite = false) => ({ id, name: 'computer_write_file',
          arguments: { path, content, ...(overwrite ? { mode: 'overwrite' } : {}), ...(mode === "manual" ? {} : { deliveryTargetId: "report" }) } });
        const calls = [write("write", "report.txt", "Organization A: 35 employees", mode === "versions")];
        if (mode === "alternatives") calls.push(write("second", "other.txt", "second option"));
        return { content: '', finishReason: 'tool_calls', toolCalls: calls };
      }
      if (turn === 2 && (automatic || fallback)) {
        const receipt = request.messages.find(message => message.role === "tool" && message.name === "register_artifacts");
        assert.ok(receipt);
        if (fallback) {
          fallbackReceipt = receipt.content;
          throw new Error("fixture stops at the manual decision");
        }
        assert.match(receipt.content, /artifactRef/);
        registeredRequest = request;
        for (const name of ["request_work_transition", "submit_step_candidate", "computer_write_file", "read_result"])
          assert.ok(request.tools.some(tool => tool.name === name), name);
        assert.doesNotMatch(JSON.stringify(request.tools), /expand_methods/);
        assert.match(request.runtimeContext!.content, /Organization A has 35 employees|organization A has 35 employees/);
      }
      if (mode === "inspect" && turn === 2) {
        const event = (await runs.events("owner", request.runId)).find(e => e.type === "tool.result_committed" && e.data.toolCallId === "write")!;
        const resultId = (event.data.resultRef as { resultId: string }).resultId;
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "inspect", name: "read_result", arguments: { resultId } }] };
      }
      if (mode === "inspect" && turn === 3) {
        assert.ok(request.messages.some(m => m.role === "tool" && m.name === "read_result" && m.content.includes("report.txt")));
        assert.ok(request.tools.some(t => t.name === "submit_step_candidate"));
      }
      if (turn === 2 && !automatic) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'register', name: 'register_artifacts', arguments: { files: [{ path: 'report.txt' }] } }] };
      const state = JSON.parse((await f.state.records.find('canonical_run_states', { run_id: request.runId }))[0]!.state_json);
      assert.notEqual(state.targets.report.status, 'accepted', 'file registration cannot accept the business target');
      const run = await runs.get('owner', request.runId);
      await rm(join(f.workspaceRoot, 'conversations', run.conversationId!, 'report.txt'), { force: true });
      const output = 'The report states organization A has 35 employees.';
      if (mode !== "manual" && mode !== "versions") {
        const receipt = request.messages.find(item => item.role === "tool" && item.name === "register_artifacts");
        assert.ok(receipt);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "submit", name: "submit_step_candidate",
          arguments: { output, deliveries: [{ targetId: "report", artifactRefs: [JSON.parse(receipt.content).artifacts[0].artifactRef] }] } }] };
      }
      return { content: output, finishReason: 'stop', toolCalls: [] };
    } }), maxSteps: 5,
  });
  const started = await runs.startConversation('owner', goal, { allowDangerousTools: true });
  await runs.whenRunIdle(started.id);
  const run = await runs.get("owner", started.id);
  const events = await runs.events('owner', run.id);
  const registrations = events.filter(e => e.type === "tool.planned" && e.data.toolName === "register_artifacts");
  assert.equal(registrations.length, 1);
  assert.equal(!!registrations[0]!.data.runtimeOwned, automatic || fallback || mode === "versions");
  assert.equal(policyCalls, 1);
  assert.equal(events.filter(e => e.type === "terminal.delivery_committed").length, fallback ? 0 : 1);
  assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "computer_write_file").length,
    mode === "alternatives" || mode === "versions" ? 2 : 1, JSON.stringify(events.filter(e => e.type === "tool.failed" || e.type === "tool.rejected")));
  if (mode === "automatic") {
    const producer = events.find(e => e.type === "tool.result_committed" && e.data.toolCallId === "write")!;
    const commit = events.find(e => e.type === "tool.result_committed" && e.data.toolName === "register_artifacts")!;
    const next = events.find(e => e.type === "model.request.started" && e.seq > producer.seq)!;
    assert.ok(producer.seq < registrations[0]!.seq && registrations[0]!.seq < commit.seq && commit.seq < next.seq);
    assert.ok(registeredRequest);
    await assertRegistrationWire(t, registeredRequest, String(commit.data.toolCallId));
  }
  if (fallback) {
    assert.equal(events.filter(e => e.type === "tool.failed" && e.data.toolName === "register_artifacts").length, 1);
    assert.equal((await runs.processArtifacts("owner", run.id)).filter(item => item.registration).length, 0);
    assert.match(fallbackReceipt ?? "", mode === "denied" ? /REVOKED|Registration denied/ : /version changed/);
    return;
  }
  if (mode === "inspect") {
    assert.equal(events.filter(e => e.type === "step_execution.methods_requested").length, 0);
    assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "read_result").length, 1);
    assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "computer_write_file").length, 1);
    assert.ok(!events.some(e => ["tool.rejected", "tool.failed", "work.transition.applied"].includes(e.type)));
  }
  assert.equal(turn, mode === "automatic" ? 2 : 3);
  assert.equal(run.status, 'completed', JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
  assert.equal(events.some(e => ['bind_delivery_target', 'verify_artifact_acceptance'].includes(String(e.data.toolName))), false, JSON.stringify(events.filter(e => ['tool.completed','runtime.artifact_acceptance.scheduled'].includes(e.type))));
  const artifacts = await runs.processArtifacts('owner', run.id);
  assert.equal(artifacts.filter(item => item.registration).length, 1);
  // The live file was removed after registration. The terminal history event
  // must publish the accepted version, without re-reading the workspace.
  const delivered = artifacts.find(item => item.registration)!;
  assert.equal((await runs.readProcessArtifact("owner", run.id, delivered.id)).content.toString(), "Organization A: 35 employees");
  assert.equal(delivered.role, 'final');
  const [row] = await f.state.records.find('registered_artifacts', { run_id: run.id, artifact_id: delivered.id });
  const [update] = historyUpdates('registered_artifacts', 'registered', undefined, row);
  assert.equal(update!.payload.role, 'final');
  assert.equal(update!.payload.sha256, delivered.sha256);
  assert.deepEqual(update!.payload.verification.targetIds, ['report']);
  assert.equal((await runs.readProcessArtifact('owner', run.id, delivered.id)).artifact.role, 'final');
});

async function assertRegistrationWire(t: test.TestContext, request: ModelInvocation, callId: string) {
  const sent: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const wire = JSON.parse(String(init.body));
    sent.push(wire);
    const body = wire.input ? { id: "resp_fixture", status: "completed", output_text: "done" }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }] };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  });
  for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
    const provider = new Model({ baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-only-key", model: "fixture-model",
      maxAttempts: 1, contextWindowTokens: 128000, maxOutputTokens: 4096 });
    await provider.complete(request);
    const wire = sent.at(-1);
    assert.deepEqual(wire.tools.map((t: any) => t.name ?? t.function.name), request.tools.map(t => t.name));
    assert.doesNotMatch(JSON.stringify(wire.tools), /expand_methods/);
    const calls = wire.input ? wire.input.filter((x: any) => x.type === "function_call" && x.call_id === callId)
      : wire.messages.flatMap((x: any) => x.tool_calls ?? []).filter((x: any) => x.id === callId).map((x: any) => x.function);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "register_artifacts");
    assert.deepEqual(JSON.parse(calls[0].arguments), { files: [{ path: "report.txt" }] });
    const results = wire.input ? wire.input.filter((x: any) => x.type === "function_call_output" && x.call_id === callId)
      : wire.messages.filter((x: any) => x.role === "tool" && x.tool_call_id === callId);
    assert.equal(results.length, 1);
    assert.match(JSON.stringify(results), /artifactRef/);
    assert.doesNotMatch(JSON.stringify(wire), /expectedArtifactVersions/);
  }
  assert.equal(sent.length, 2);
}

test('legacy convergence preserves the exact historical archive descriptor and download identity', async t => {
  const f = await fixture(t); await writeFile(join(f.workspaceRoot, 'old.txt'), 'legacy');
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

for (const revised of [false, true]) test(`a path-only export registers each version once and downloads the published version after reopen (revised=${revised})`, async t => {
  const f = await fixture(t);
  const goal = "Export an account list as CSV and tell me the account count.";
  const path = "account-list.csv";
  const initialBytes = "account,count\nSynthetic,1\n";
  const updatedBytes = "account,count\nSynthetic,1\nSynthetic-2,1\n";
  const bytes = revised ? updatedBytes : initialBytes;
  let exports = 0, turns = 0;
  const base = {
    decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, workspaceRoot: f.workspaceRoot,
    artifactArchiveStore: f.archive, assessmentMode: "auto_approve" as const,
  };
  const create = (database: AppDatabase) => withPlanFixture({ ...base, database, skills: new SkillService(database),
    tools: [{ name: "export_accounts", description: "Export the synthetic account list",
      inputSchema: { type: "object", properties: { revision: { type: "boolean" } } }, parse: value => value, capabilities: [{ id: "accounts.export", category: "write" }],
      async execute({ grant }, input) {
        exports++;
        const revision = (input as { revision?: boolean }).revision === true;
        await writeFile(join(grant.workspaceRoot!, path), revision ? updatedBytes : initialBytes);
        return { path, rowCount: revision ? 2 : 1 };
      } }],
    compiledPlan: () => ({ plan: async () => ({ goal, selectedSkillIds: [], steps: [{
      id: "export", objective: goal, targetIds: ["file", "answer"], dependencies: [], skillIds: [],
      requiredCapabilities: ["accounts.export", "workspace_artifact_write"],
      successCriteria: [{ id: "count", targetId: "answer", description: "State the count", source: "task" as const }],
    }] }) }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, async complete(request) {
      const call = (name: string, args: unknown) => ({ content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: name + "-" + turns, name, arguments: args }] });
      if (request.runId.startsWith("conversation-turn:")) return call("resolve_conversation_turn", {
        mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal, evidenceStrategy: "none", userConstraints: [],
        memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        taskIntent: { fileRequests: [{ targetId: "file", purpose: "Account list", requestQuote: goal, kind: "document", format: "csv" }],
          conversationOutputs: ["Report the count"] },
      });
      turns++;
      assert.ok(request.tools.every(tool => tool.name !== "bind_delivery_target"));
      if (turns === 1) return call("export_accounts", {});
      if (turns === 2) {
        const result = request.messages.find(message => message.role === "tool" && message.name === "export_accounts");
        assert.ok(result);
        const { resultRef, ...receipt } = JSON.parse(result.content);
        assert.ok(resultRef);
        assert.deepEqual(receipt, { path, rowCount: 1 });
        return call("register_artifacts", { files: [{ path }] });
      }
      if (revised && turns === 3) return call("export_accounts", { revision: true });
      if (revised && turns === 4) return call("register_artifacts", { files: [{ path }] });
      assert.equal(turns, revised ? 5 : 3);
      return { content: revised ? "The export contains two accounts." : "The export contains one account.", finishReason: "stop", toolCalls: [] };
    } }),
  });
  const runs = create(f.database);
  const started = await runs.startConversation("owner", goal, { allowDangerousTools: true });
  await runs.whenRunIdle(started.id);
  const run = await runs.get("owner", started.id);
  const events = await runs.events("owner", run.id);
  assert.equal(run.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type)).slice(-6)));
  assert.match(run.output!, revised ? /two accounts/ : /one account/);
  assert.equal(exports, revised ? 2 : 1);
  assert.equal(events.filter(e => e.type === "tool.result_committed" && e.data.toolName === "register_artifacts").length, revised ? 2 : 1);
  assert.equal(events.filter(e => e.type === "candidate.rejected").length, 0);
  assert.equal(events.filter(e => e.type === "terminal.delivery_committed").length, 1);
  assert.equal(events.some(e => e.data.toolName === "verify_artifact_acceptance"), false);
  await writeFile(join(f.workspaceRoot, "conversations", run.conversationId!, path), "replaced live bytes");
  const reopened = new AppDatabase(join(f.root, "state.db"));
  const host = create(reopened);
  try {
    const files = (await host.processArtifacts("owner", run.id)).filter(file => file.role === "final");
    assert.equal(files.length, 1);
    assert.equal(files[0]!.registration?.versionId, createHash("sha256").update(bytes).digest("hex"));
    assert.equal((await host.readProcessArtifact("owner", run.id, files[0]!.id)).content.toString(), bytes);
    await assert.rejects(host.readProcessArtifact("foreign", run.id, files[0]!.id));
  } finally { await host.closeRunEvents(); await reopened.close(); }
});
