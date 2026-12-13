import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { createDeliveryBindingTool, DELIVERY_BINDING_CAPABILITY } from "../src/tools/delivery-binding-tool.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { WorkProductContext } from "../src/runtime/work-product-context.ts";
import { deriveWorkProductObservations } from "../src/runtime/work-product-observations.ts";
import { selectRecoveryWorkProducts, refreshRecoveryWorkProducts } from "../src/runtime/recovery-work-products.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { ArtifactRepairProgress } from "../src/runtime/artifact-repair-progress.ts";
import { deriveRuntimeStepEvidenceState, runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";
import { deriveCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppError } from "../src/shared/errors.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const fixture = JSON.parse(await fs.readFile(new URL("./fixtures/run-9f15bb4f/events.json", import.meta.url), "utf8"));
const path = "artifacts/warehouse_finished_goods_inventory_pie.png";
const sha = "27782ce04b119e6b967b140ee4f65f4b43cf6c5050232c7c8df8868e192ce58b";
const targetId = "warehouse_finished_goods_inventory_pie_chart";
const target = { targetId, kind: "image", purpose: "Inventory distribution" };
const snapshot = async () => ({ kind: "content_addressed" as const, path: "snapshot.json", sha256: sha, bytes: 1, characters: 1 });
const products = (root: string, goalId = "repair") => new WorkProductContext(fixture.runId, { goalId, goal: "chart", workspaceId: root, deliveryTargets: [target], storeSnapshot: snapshot });
const scope = (root: string) => createCapabilityGrant({ actorUserId: "owner", runId: fixture.runId, planId: "plan", stepId: "repair", depth: 0,
  workspaceRoot: root, artifactTargetIds: [targetId], allowedToolNames: ["computer_read_file", "verify_artifact_acceptance", "bind_delivery_target"], allowedSkillIds: [] });
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
async function workspace(t: any) {
  const root = await fs.mkdtemp(join(tmpdir(), "9f15-kernel-")); t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(join(root, "artifacts"));
  await fs.copyFile(new URL("./fixtures/run-9f15bb4f/chart.png", import.meta.url), join(root, path));
  return root;
}

test("real PNG character read observes physical identity, then binds and verifies without rewriting", async t => {
  const root = await workspace(t), grant = scope(root), context = products(root);
  const executor = new ComputerExecutor(root);
  const tools = createComputerTools(executor);
  const read = tools.find(tool => tool.name === "computer_read_file")!;
  const result: any = await read.execute({ grant }, read.parse({ path, expectedSha256: sha, select: { kind: "characters", characterCount: 1 } }));
  assert.equal(result.sha256, sha); assert.equal(result.bytes, 91587); assert.equal(result.content, "");
  assert.equal(result.contentEncoding, "binary"); assert.match(result.diagnostic, /not UTF-8|not UTF|not.*UTF/);
  assert.equal(result.nextRead, null); assert.equal(result.contentLocation, undefined);
  context.capture({ type: "tool.completed", data: { toolCallId: "read-png", toolName: read.name, result: JSON.stringify(result) } });
  const version = context.derive().observations.objects[0]!.currentVersionId!;
  const bind = createDeliveryBindingTool(context, grant);
  const selection: any = await bind.execute({ grant }, bind.parse({ targetId, artifacts: [{ path, versionId: version }] }));
  context.capture({ type: "tool.completed", data: { toolCallId: "bind", toolName: bind.name, result: JSON.stringify(selection) } });
  assert.equal(context.derive().semantics.deliveryTargets?.length, 1);
  const verify = tools.find(tool => tool.name === "verify_artifact_acceptance")!;
  const receipt: any = await verify.execute({ grant }, verify.parse({ artifactPath: path, profileId: "image" }));
  assert.equal(receipt.artifact.sha256, sha); assert.equal(receipt.verdict, "accepted");
  assert.equal(hash(await fs.readFile(join(root, path))), sha);
});

test("all text selectors share a physical version, windows carry separate digests and stale pins reject", async t => {
  const root = await workspace(t), grant = scope(root);
  const contents = '{"rows":[0,1],"text":"中文"}\n'; await fs.writeFile(join(root, "text.json"), contents);
  const reader = createComputerTools(new ComputerExecutor(root)).find(tool => tool.name === "computer_read_file")!;
  const read = (select: any, expectedSha256?: string) => reader.execute({ grant }, reader.parse({ path: "text.json", select, expectedSha256 })) as Promise<any>;
  for (const select of [{ kind: "metadata" }, { kind: "lines", startLine: 1 }, { kind: "characters", characterCount: 2 }, { kind: "json" }]) {
    const result = await read(select, hash(contents)); assert.equal(result.sha256, hash(contents)); assert.equal(result.bytes, Buffer.byteLength(contents));
    if (select.kind === "characters") { assert.equal(result.windowSha256, hash(result.content)); assert.notEqual(result.windowSha256, result.sha256); assert.ok(result.revisionId); }
  }
  await fs.writeFile(join(root, "text.json"), '{"rows":[9]}');
  for (const select of [{ kind: "metadata" }, { kind: "lines", startLine: 1 }, { kind: "characters" }, { kind: "json" }]) await assert.rejects(() => read(select, hash(contents)), /version changed/);
});

test("historical #697 cannot downgrade #461 identity or its version-bound checks", () => {
  const events = fixture.events.map((event: any) => ({ runId: fixture.runId, workspaceId: "workspace", seq: event.seq,
    evidence: { ...event.data, result: event.data.result, isError: false } }));
  const state = deriveWorkProductObservations({ runId: fixture.runId, workspaceId: "workspace", events });
  const object = state.objects.find(object => object.path === path)!;
  assert.equal(object.versions.at(-1)!.sha256, sha); assert.equal(object.versions.at(-1)!.bytes, 91587);
  assert.ok(object.checks.every(check => check.binding === "current"));
});

for (const change of ["unchanged", "modified", "deleted"] as const) test(`recovery carries selected observations and provenance, rechecks disk (${change}), persists across reopen`, async t => {
  const root = await workspace(t), original = fixture.events.filter((event: any) => event.seq !== 697);
  const events = [{ seq: 1, type: "plan.step.started", data: { stepId: "produce" } }, ...original,
    { seq: 550, type: "tool.completed", data: { toolCallId: "unrelated", toolName: "computer_write_file", result: JSON.stringify({ path: "unrelated.txt", bytes: 8, sha256: hash("other") }) } }];
  const selected = selectRecoveryWorkProducts({ runId: fixture.runId, workspaceId: root, events,
    sourceStepIds: ["produce"], targetIds: [targetId], selectedCallIds: new Set() });
  assert.deepEqual(selected.toolCallIds.sort(), original.map((event: any) => event.data.toolCallId).sort());
  assert.ok(selected.events.every(event => (event.data.workProductOrigin as any).stepId === "produce"));
  // The computation source is separately re-observed when it is available; fixture uses only the delivered PNG.
  if (change === "modified") await fs.writeFile(join(root, path), "replacement");
  if (change === "deleted") await fs.unlink(join(root, path));
  const refresh = await refreshRecoveryWorkProducts({ workspaceRoot: root, paths: [path], stepId: "repair" });
  const context = products(root); for (const event of [...selected.events, ...refresh]) context.capture(event);
  const object = context.derive().observations.objects.find(object => object.path === path)!;
  assert.ok(object.checks.every(check => check.binding === (change === "unchanged" ? "current" : "historical")));
  assert.equal(context.derive().semantics.deliveryTargets?.length, change === "unchanged" ? 1 : 0);
  const dbPath = join(root, "runtime.db"); let db = new AppDatabase(dbPath);
  await db.prepare("INSERT INTO runs(id, owner_user_id, depth, allow_dangerous_tools, status, input, created_at) VALUES (?, 'owner', 0, 0, 'running', 'chart', 1)").run(fixture.runId);
  const records = [{ type: "plan.step.started", data: { stepId: "repair" } }, { type: "recovery.work_products_carried", data: { stepId: "repair", workspaceId: root, events: selected.events } }, ...refresh];
  for (const [index, event] of records.entries()) await db.prepare("INSERT INTO run_events(run_id, seq, type, payload_json, created_at) VALUES (?, ?, ?, ?, 1)").run(fixture.runId, index + 1, event.type, JSON.stringify(event.data));
  db.close(); db = new AppDatabase(dbPath);
  const stored: any[] = await db.prepare("SELECT seq, type, payload_json FROM run_events WHERE run_id = ? ORDER BY seq").all(fixture.runId);
  const transcript = reconstructRecoveryTranscript({ userInput: "chart", stepId: "repair", events: stored.map(event => ({ seq: event.seq, type: event.type, data: JSON.parse(event.payload_json) })) });
  const reopened = products(root); for (const event of transcript.workProductEvents ?? []) reopened.capture(event);
  assert.deepEqual(reopened.derive(), context.derive()); db.close();
  const binding = createDeliveryBindingTool(context, scope(root));
  if (change !== "unchanged") await assert.rejects(() => binding.execute({ grant: scope(root) }, { targetId, artifacts: [{ path, versionId: object.versions[0]!.id }] }), /current.*observed/);
});

test("catalog discovery grants no scope; host plugin enable/disable, unknown tools and foreign scopes fail closed", async t => {
  const root = await workspace(t), grant = scope(root), context = products(root);
  const db = new AppDatabase(":memory:"); t.after(() => db.close());
  const runs = new RunService({ database: db, skills: new SkillService(db), workspaceRoot: root,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => { throw Error("unused"); } }) });
  assert.deepEqual(runs.toolCatalog().find(tool => tool.name === "bind_delivery_target"), DELIVERY_BINDING_CAPABILITY);
  const metadata = await new ComputerExecutor(root).inspectFile(path);
  context.capture({ type: "tool.completed", data: { toolCallId: "observe", toolName: "computer_read_file", result: JSON.stringify(metadata) } });
  const tool = createDeliveryBindingTool(context, grant), versionId = context.derive().observations.objects[0]!.currentVersionId!;
  let enabled = true; const known = new Set(runs.toolCatalog().map(tool => tool.name));
  const registry = new ToolRegistry([], { plugins: [{ id: "host", version: "1", evaluate: input => known.has(input.call.name) && enabled
    ? { decision: "allow" } : { decision: "deny", code: "TOOL_POLICY_DENIED", reason: "Explicitly disabled or unknown" } }] }).withTools([tool]);
  const call = { id: "bind", name: tool.name, arguments: { targetId, artifacts: [{ path, versionId }] } };
  await registry.materialize(grant).prepare(call).execute({ grant });
  enabled = false; await assert.rejects(() => registry.materialize(grant).prepare(call).execute({ grant }), /disabled/);
  assert.throws(() => registry.materialize(grant).prepare({ ...call, name: "unknown" }), /not available/);
  for (const foreign of [{ ...grant, actorUserId: "other" }, { ...grant, runId: "other" }, { ...grant, planId: "other" }, { ...grant, stepId: "other" }]) {
    assert.throws(() => registry.materialize(foreign).prepare(call), /not available/);
    await assert.rejects(() => tool.execute({ grant: foreign }, call.arguments), /outside/);
  }
  await fs.writeFile(join(root, path), "new bytes"); enabled = true;
  await assert.rejects(() => registry.materialize(grant).prepare(call).execute({ grant }), /changed since observation/);
});

test("accepted image plus recovered computation retains precise source gap and bounds duplicate checking", () => {
  const policy = runtimeStepToolProgressPolicy(["artifact_path", "artifact_acceptance", "source_summary"], { artifactDeliveryRequired: true, expectedArtifactKind: "image" });
  const evidence: any[] = fixture.events.filter((event: any) => event.seq !== 697).map((event: any) => ({ ...event.data, isError: false }));
  const state = deriveRuntimeStepEvidenceState({ policy, evidence })!;
  assert.equal(state.workProduct.status, "accepted"); assert.equal(state.pendingComputation, undefined);
  assert.deepEqual(state.missingToolEvidenceKinds, ["source_summary"]);
  const tracker = new ArtifactRepairProgress();
  for (let i = 1; i <= 5; i++) {
    const view = deriveCurrentDecisionView({ runId: fixture.runId, evidence: state, toolEvidence: evidence });
    const checkpoint = tracker.observe({ policy, view, latestEvidence: [evidence.at(-1)], toolEffect: () => "read" });
    assert.deepEqual(checkpoint?.missingEvidenceKinds, ["source_summary"]);
    assert.equal(checkpoint?.assessmentRequired, i >= 5);
    assert.deepEqual(checkpoint?.failedToolCallIds, []);
  }
});

test("changing progress envelopes and argument order cannot evade repeated prepare no-progress detection", async t => {
  const root = await workspace(t); let turns = 0, executed = 0; const events: any[] = [];
  const grant = scope(root);
  await assert.rejects(() => runAgentLoop({ runId: fixture.runId, input: "chart", systemPrompt: "chart", grant,
    tools: new ToolRegistry(createComputerTools(new ComputerExecutor(root))), maxSteps: 80,
    progressPolicy: runtimeStepToolProgressPolicy(["artifact_path", "artifact_acceptance"], { expectedArtifactKind: "image" }),
    workProductContext: { goalId: "repair", goal: "chart", workspaceId: root, deliveryTargets: [target], storeSnapshot: snapshot },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      turns++;
      if (request.tools.length === 0) return { content: "Missing file observation; existing bytes were not inspected.", finishReason: "stop", toolCalls: [] };
      const args = turns % 2 ? { artifactPath: path, profileId: "image" } : { profileId: "image", artifactPath: path };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `verify-${turns}`, name: "verify_artifact_acceptance", arguments: { ...args,
        _agentloopContext: { decision: { target: targetId, progress: `attempt ${turns}`, remaining: "identity", purpose: "inspect", evidence: [], disposition: "retain" } } } }] };
    } }, emit: event => { events.push(event); if (event.type === "tool.completed") executed++; },
  }), (error: any) => error instanceof AppError && error.details?.reason === "repeated_prepare_rejection");
  assert.equal(events.filter(event => event.type === "tool.rejected").length, 2); assert.equal(executed, 0);
  assert.ok(turns <= 3); assert.ok(!events.some(event => event.type === "loop.limit_exceeded"));
});

test("full RunService recovery reuses an accepted PNG, reads the bound producing Result and never regenerates", async t => {
  const root = await workspace(t); const db = new AppDatabase(join(root, "service.db")); t.after(() => db.close());
  let produced = 0, phase = 0, repairRead = false, boundResultId = "", repairAssessed = false, recovering = false;
  const { approvingTestAssessor } = await import("./runtime-test-helpers.ts");
  const runs = new RunService({ database: db, workspaceRoot: root, skills: new SkillService(db), maxSteps: 20,
    computerCommandRunner: async request => {
      produced++; await fs.mkdir(join(request.cwd, "artifacts"), { recursive: true });
      await fs.copyFile(new URL("./fixtures/run-9f15bb4f/chart.png", import.meta.url), join(request.cwd, path));
      return { exitCode: 0, stdout: "generated", stderr: "", signal: null };
    },
    plannerFactory: () => ({ plan: async () => ({ goal: "Create chart", selectedSkillIds: [], steps: [{ id: "produce", objective: "Create chart", dependencies: [], skillIds: [],
      targetIds: [targetId], requiredCapabilities: ["workspace_artifact_write", "artifact_acceptance"],
      successCriteria: [{ id: "accurate-source", description: "Ground the chart in supplied source", source: "task" }] }] }) }),
    assessorFactory: () => ({ assess: async input => {
      const assessment = await approvingTestAssessor().assess(input);
      if (input.step.id !== "produce") {
        repairAssessed = true;
        const calls = input.evidence.toolCalls;
        assert.ok(calls.some(call => call.toolName === "read_result"));
        assert.ok(calls.some(call => call.toolName === "verify_artifact_acceptance"));
        return assessment;
      }
      const result = input.evidence.toolCalls.find(call => call.toolName === "computer_run_command")!;
      boundResultId = result.resultRef!.resultId;
      return { ...assessment, approved: false, criteria: assessment.criteria.map(criterion => ({ ...criterion, satisfied: false })),
        feedback: "Explain the source from the existing generated result; do not rebuild.",
        failedBoundary: { stepId: "produce", missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [boundResultId],
          suggestedRepairShape: "repair_leaf", repairPrerequisite: "existing_evidence" } };
    } }),
    planRevisionAssessorFactory: () => ({ assess: async () => ({ approved: true, feedback: "reuse existing version", evidenceRefs: [] }) }),
    recoveryPlannerFactory: () => ({ decide: async input => {
      recovering = true;
      const { repairLeafForFailedBoundary } = await import("../src/runtime/run-service.ts");
      const repair = repairLeafForFailedBoundary(input.plan!.steps.find(step => step.id === "produce")!, input.failedBoundary!, input.plan!.version);
      return { actionId: input.action.id, expectedActionRevision: input.action.revision, decision: "revise_plan" as const,
        rationale: "Reuse PNG and consume original producing Result", evidenceRefs: [boundResultId], planRevision: {
          schema: "agentloop.outcomePlan/v2" as const, shape: "recovery_patch" as const, goal: input.plan!.goal, selectedSkillIds: [],
          steps: [{ ...repair, id: "repair" }],
        } };
    } }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
        mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: "Create chart", evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] },
        userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
          deliverables: [{ targetId, purpose: "Chart", expectedArtifactCount: 1, action: "create", kind: "image", surface: "workspace_artifact" }] },
      } }] };
      if ((request.runtimeContext?.content ?? "").includes("<runtime_failure_report>")) return { content: "Stopped", finishReason: "stop", toolCalls: [] };
      if (recovering && !repairRead) {
        repairRead = true;
        assert.match(request.runtimeContext?.content ?? "", /27782ce04b119/);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "consume-producer", name: "read_result", arguments: { resultId: boundResultId } }] };
      }
      if (phase++ === 0) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "produce-once", name: "computer_run_command",
        arguments: { command: "host", args: [], outputBindings: [{ targetId, path }] } }] };
      return { content: "The chart uses the recorded distribution.", finishReason: "stop", toolCalls: [] };
    } }),
  });
  const run = await runs.executeConversation("owner", "Create chart", { allowDangerousTools: true });
  const events = await runs.events("owner", run.id);
  if (run.status !== "completed") await fs.writeFile("/tmp/9f-service-events.json", JSON.stringify(events, null, 2));
  assert.equal(run.status, "completed", JSON.stringify(events.filter(event => /failed|rejected/.test(event.type))));
  assert.equal(produced, 1); assert.equal(repairRead, true); assert.equal(repairAssessed, true);
  assert.ok(events.some(event => event.type === "recovery.work_products_carried"));
  assert.ok(events.some(event => event.type === "recovery.work_product_observed"));
  assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, 1);
});

test("Assessment receives generated/checked status and the actual source gap after bounded redundant reads", async t => {
  const root = await workspace(t), grant = scope(root); let turns = 0, assessments = 0;
  const initial = fixture.events.filter((event: any) => event.seq !== 697);
  const evidence = initial.map((event: any) => ({ ...event.data, isError: false }));
  await assert.rejects(() => runAgentLoop({ runId: fixture.runId, input: "chart", systemPrompt: "chart", grant,
    maxSteps: 80, tools: new ToolRegistry(createComputerTools(new ComputerExecutor(root))),
    initialWorkProductEvents: initial, initialToolEvidence: evidence,
    workProductContext: { goalId: "repair", goal: "chart", workspaceId: root, deliveryTargets: [target], storeSnapshot: snapshot },
    progressPolicy: runtimeStepToolProgressPolicy(["artifact_path", "artifact_acceptance", "source_summary"], { expectedArtifactKind: "image", artifactDeliveryRequired: true }),
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      turns++;
      if (request.tools.length === 0) return { content: "Chart exists; its data source still needs confirmation.", finishReason: "stop", toolCalls: [] };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `redundant-${turns}`, name: "computer_read_file", arguments: { path, select: { kind: "metadata" } } }] };
    } }, evaluateCandidate: async candidate => {
      assessments++;
      assert.match(candidate.output, /generated.*physical checks passed/);
      assert.match(candidate.output, /Missing tool evidence: source_summary/);
      assert.doesNotMatch(candidate.output, /not yet complete/);
      assert.ok(candidate.toolEvidence.some(item => item.toolCallId === initial[0].data.toolCallId));
      return { approved: false, feedback: "Source provenance remains required", failedBoundary: { stepId: "repair", missingEvidenceKinds: ["source_summary"],
        violatedSkillRequirements: [], reusableEvidenceRefs: [], suggestedRepairShape: "repair_leaf" } };
    },
  }), (error: any) => error.details?.reason === "artifact_repair_no_progress"
    || error.details?.reason === "unchanged_observation_after_synthesis_request");
  assert.equal(assessments, 1); assert.ok(turns <= 6);
});

test("text identity rejects changes during observation rather than attaching a mismatched hash", async t => {
  const root = await workspace(t), file = join(root, "changing.txt");
  await fs.writeFile(file, "before\n".repeat(300));
  const originalOpen = fs.stat; let mutations = 0;
  // Deterministic filesystem mutation between the before identity scan and selected read.
  fs.stat = (async (...args: Parameters<typeof fs.stat>) => {
    const stat = await originalOpen(...args);
    if (String(args[0]).endsWith("/changing.txt") && mutations++ % 2 === 1) await fs.writeFile(file, `${mutations}\n`.repeat(300));
    return stat;
  }) as typeof fs.stat;
  try {
    await assert.rejects(() => new ComputerExecutor(root).readFile("changing.txt"), /changed while/);
  } finally { fs.stat = originalOpen; }
});

test("a second recovery preserves delete/recreate order instead of replaying an older refresh last", async t => {
  const root = await workspace(t);
  const selected = selectRecoveryWorkProducts({ runId: fixture.runId, workspaceId: root,
    events: [{ seq: 1, type: "plan.step.started", data: { stepId: "produce" } }, ...fixture.events.filter((event: any) => event.seq !== 697)],
    sourceStepIds: ["produce"], targetIds: [targetId], selectedCallIds: new Set() });
  await fs.unlink(join(root, path));
  const [deleted] = await refreshRecoveryWorkProducts({ workspaceRoot: root, paths: [path], stepId: "repair" });
  const regenerated = { seq: 605, type: "tool.completed", data: { toolCallId: "later-generation", toolName: "computer_run_command",
    result: JSON.stringify({ exitCode: 0, fileChanges: [{ path, changeType: "created", bytes: 91587, sha256: sha }], outputBindings: [{ targetId, path }] }) } };
  const accepted = { ...fixture.events.find((event: any) => event.seq === 549), seq: 606,
    data: { ...fixture.events.find((event: any) => event.seq === 549).data, toolCallId: "later-check" } };
  const second = selectRecoveryWorkProducts({ runId: fixture.runId, workspaceId: root,
    events: [{ seq: 600, type: "plan.step.started", data: { stepId: "repair" } },
      { seq: 601, type: "recovery.work_products_carried", data: { workspaceId: root, events: selected.events } },
      { ...deleted, seq: 602 }, regenerated, accepted], sourceStepIds: ["repair"], targetIds: [targetId], selectedCallIds: new Set() });
  const context = products(root); for (const event of second.events) context.capture(event);
  const object = context.derive().observations.objects.find(object => object.path === path)!;
  assert.equal(object.presence, "present"); assert.equal(object.versions.length, 3);
  const checks = object.checks;
  assert.ok(checks.slice(0, 6).every(check => check.binding === "historical"));
  assert.ok(checks.slice(6).every(check => check.binding === "current"));
});
