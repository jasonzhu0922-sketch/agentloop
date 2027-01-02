import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppError } from "../src/shared/errors.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { RecoveryRepository } from "../src/runtime/recovery-repository.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

for (const mode of ["waiting", "ready", "revoked", "changed", "denied_advance", "denied_resume", "concurrent", "competing_hosts", "legacy_proposal", "unresolved_tool", "cancelled"] as const) {
  test(`durable execution checkpoint after reopen: ${mode}`, async t => {
    const root = await mkdtemp(join(tmpdir(), "execution-checkpoint-"));
    const file = join(root, "runtime.sqlite");
    let database = new AppDatabase(file), reads = 0, interrupted = false, revoked = false;
    t.after(async () => { await database.close(); await rm(root, { recursive: true, force: true }); });
    let denied = false, requests = 0;
    const create = (capabilityRevision = "original") => withPlanFixture({ database,
      decisionHost: { capabilityRevision, async authorize() {
        if (denied) throw new AppError("FORBIDDEN", "live_grant_revoked", 403);
      } }, workspaceRoot: root, skills: new SkillService(database),
      decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, compiledPlan: singleStepTestPlanner,
      assessmentMode: "auto_approve", tools: [{ name: "inspect", description: "Read a fixed authorized edition",
        capabilities: [{ id: "edition.read", category: "read" }], isAvailableInGrant: () => !revoked,
        effect: "read", replaySafe: true, executionMode: "parallel", inputSchema: { type: "object" }, parse: x => x,
        execute: async () => { reads++; return { edition: "edition-A", value: 42 }; } }],
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS,
        complete: async () => { throw new Error("stream boundary expected"); },
        streamComplete: async (request, sink) => {
          requests++;
          assert.ok(!request.tools.some(tool => tool.name.startsWith("submit_recovery_")));
          if (!reads) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read-once", name: "inspect", arguments: {} }] };
          assert.match(JSON.stringify(request), /edition-A/);
          if (!interrupted) {
            interrupted = true;
            await sink({ type: "text_delta", text: "partial" });
            throw new AppError("MODEL_ERROR", "Interrupted after a visible delta", 502, { streamFailureStage: "read",
              streamReceipt: { sinkEmissionObserved: true, anomalyReasons: ["stream_consumption_failed"] } });
          }
          return { content: "The verified edition-A value is 42.", finishReason: "stop", toolCalls: [] };
        } }) });
    let service = create();
    const paused = await service.execute("owner", "Inspect the edition and report its value.");
    assert.equal(paused.status, "running");
    let detail = await service.recoveryForRun("owner", paused.id);
    assert.equal(detail.state?.state, "waiting_recovery");
    assert.equal(detail.action?.metadata.reason, "model_stream_interrupted");
    if (mode === "ready" || mode === "denied_resume") await service.advanceRecovery("owner", paused.id);
    if (mode === "legacy_proposal") await new RecoveryRepository(database).submit(paused.id, {
      actionId: detail.action!.id, expectedActionRevision: detail.action!.revision,
      decision: "fail", rationale: "Historical uncommitted business proposal", evidenceRefs: [] });
    if (mode === "unresolved_tool") {
      const actions = new RuntimeActionRepository(database);
      const unknown = await actions.dispatch({ runId: paused.id, planId: detail.action!.planId, stepId: detail.action!.stepId,
        kind: "tool_call", deadlineMs: 10_000, metadata: { toolName: "external_effect" } });
      await database.prepare("UPDATE runtime_actions SET state = 'recovery_required' WHERE id = ?").run(unknown.id);
    }
    await service.closeRunEvents();
    database.close(); database = new AppDatabase(file); service = create(mode === "changed" ? "rotated" : "original");
    if (mode === "denied_advance" || mode === "denied_resume" || mode === "changed") {
      denied = mode !== "changed";
      const resume = mode === "denied_resume";
      const before = requests;
      await assert.rejects(resume ? service.resumeRecovery("owner", paused.id) : service.advanceRecovery("owner", paused.id),
        denied ? /live_grant_revoked/ : /run_capability_binding_changed/);
      assert.equal((await service.recoveryForRun("owner", paused.id)).state?.state, resume ? "ready_to_resume" : "waiting_recovery");
      assert.equal(requests, before);
      assert.equal(reads, 1);
      return;
    }
    if (mode === "revoked") revoked = true;
    if (mode === "cancelled") await service.cancel("owner", paused.id);
    if (["revoked", "legacy_proposal", "unresolved_tool", "cancelled"].includes(mode)) {
      await assert.rejects(service.advanceRecovery("owner", paused.id), (error: any) => error.code === "CONFLICT");
      assert.equal(reads, 1);
      return;
    }
    if (mode === "concurrent" || mode === "competing_hosts") {
      const other = mode === "competing_hosts" ? create() : service;
      const results = await Promise.allSettled([service.advanceRecovery("owner", paused.id), other.advanceRecovery("owner", paused.id)]);
      assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    } else if (mode !== "ready") await service.advanceRecovery("owner", paused.id);
    detail = await service.recoveryForRun("owner", paused.id);
    assert.equal(detail.state?.state, "ready_to_resume");
    const resumed = await service.resumeRecovery("owner", paused.id);
    assert.equal(resumed.status, "completed");
    assert.equal(reads, 1, "resume consumes committed evidence without reacquisition");
    await assert.rejects(service.resumeRecovery("owner", paused.id));
    const events = await service.events("owner", paused.id);
    assert.equal(events.filter(event => event.type === "recovery.proposal_attempt_started").length, 0);
    assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, 1);
    assert.equal(events.filter(event => event.type === "tool.result_committed" && event.data.toolName === "inspect").length, 1);
  });
}

test("the retired recovery model injection fails explicitly for JavaScript consumers", () => {
  const database = new AppDatabase(":memory:");
  try {
    assert.throws(() => new RunService({ database, skills: new SkillService(database),
      decisions: testDecisions, recoveryPlannerFactory: () => { throw new Error("must never be called"); } } as any),
    /recoveryPlannerFactory has retired/);
  } finally { database.close(); }
});
