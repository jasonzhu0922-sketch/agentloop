import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppDatabase, RunService, SkillService } from "@zhujun/agentloop";
import { RESOLVER_ONLY_TEST_POLICY } from "../../agentloop/tests/fixtures/resolver-only-policy.ts";
import { createPlanTemplatePlugin, createTemplatePlanner } from "../src/index.ts";

for (const valid of [true, false]) test(`fixed template goes through graph compilation and Admission (valid=${valid})`, async t => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "template-admission-"));
  const database = new AppDatabase(":memory:");
  const plugin = createPlanTemplatePlugin({
    storage: { type: "sqlite", databasePath: join(workspaceRoot, "matches.db"), migrateOnStart: true },
    config: { enabled: true, mode: "direct_use", allowDirectUse: true, minDirectUseScore: 0.1, minPlannerContextScore: 0.1 },
  });
  t.after(async () => {
    await plugin.close();
    await database.close();
    await rm(workspaceRoot, { recursive: true, force: true });
  });
  const store = await plugin.store();
  await store.migrate();
  const now = new Date().toISOString();
  await store.upsertTemplate({
    schema: "agentloop.planTemplate/v1", id: "fixed", version: 1, status: "active",
    intentFamily: "answer", sourceNeed: "none", artifactKind: "none", sideEffectKind: "none",
    acceptedSourceTypes: [], requiredCapabilities: [], requiredEvidenceKinds: ["delivery_receipt"],
    riskCeiling: "low", positiveExampleRefs: [], negativeExampleRefs: [],
    reliability: { completedRuns: 1, admittedRuns: 1, failedRuns: 0, planAdmissionFailureRate: 0,
      assessmentFailureRate: 0, repairRate: 0, avgPlannerSavedMs: 0, updatedAt: now },
    createdAt: now, updatedAt: now,
    planSkeleton: [{ id: "answer", role: "deliver", operationRef: "answer", dependsOn: valid ? [] : ["unissued"],
      inputBindings: {}, skillRoleHints: [], requiredCapabilities: [], requiredEvidenceKinds: ["delivery_receipt"],
      producedEvidenceKinds: ["delivery_receipt"] }],
  });
  let executionCalls = 0;
  const service = new RunService({
    database, workspaceRoot, skills: new SkillService(database), assessmentMode: "auto_approve",
    planningExtensions: [plugin.extension()],
    decisions: { workPolicy: RESOLVER_ONLY_TEST_POLICY, planner: createTemplatePlanner(),
      resolver: { descriptor: { id: "test.resolver", version: "1", contract: "resolver/v4",
        purposes: ["conversation", "run_input"], kind: "deterministic" },
        prepare() { throw new Error("execute() supplies a resolved task"); } },
    },
    modelFactory: () => ({ limits: { contextWindowTokens: 100000, maxOutputTokens: 4096 },
      async complete(request) {
        assert.equal(request.phase, "execution");
        executionCalls++;
        return { content: "42", finishReason: "stop", toolCalls: [] };
      } }),
  });
  const task = service.execute("owner", "Repeat the value 42.");
  if (valid) {
    const run = await task;
    assert.equal(run.status, "completed");
    assert.equal(run.output, "42");
    const events = await service.events("owner", run.id);
    assert.equal(events.filter(event => event.type === "plan.admitted").length, 1);
    assert.equal(events.some(event => event.type === "planning.turn.started"), false);
    assert.equal(executionCalls, 1);
    assert.ok((await store.matchesByRun(run.id)).some(match => match.decision === "direct_use"));
  } else {
    await assert.rejects(task, (error: any) => error.details?.initialPlanningReason === "fixed_proposal_rejected"
      && error.details.planDiagnostics?.some((issue: any) => issue.pointer === "/leaves/0/dependsOn/0" && issue.removable));
    assert.equal(executionCalls, 0);
  }
});
