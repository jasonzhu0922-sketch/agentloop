import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RecoveryContext, completeRecoveryContext } from "../src/runtime/recovery-context.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppError } from "../src/shared/errors.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const read = (id: string) => ({ id, name: "read_recovery_evidence",
  arguments: { pointer: "#/events/0/data/result", offset: 0, maxCharacters: 20 } });
async function badReadResponse(mode: "budget" | "duplicate" | "mixed") {
  const context = new RecoveryContext("read-boundary", "planning", {
    events: [{ data: { result: "exact historical evidence".repeat(500) } }],
  });
  context.repair();
  return completeRecoveryContext({ context, actionId: "review", purpose: "recovery_planning",
    invocation: { runId: "read-boundary", phase: "planning", systemPrompt: "Read first, decide afterward.", messages: [],
      tools: [{ name: "submit_recovery_decision", description: "Decide", inputSchema: { type: "object" } }] },
    model: { limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "", finishReason: "tool_calls", toolCalls:
      mode === "budget" ? Array.from({ length: 9 }, (_, index) => read(`read-${index}`))
        : mode === "duplicate" ? [read("same"), read("same")]
        : [read("read"), { id: "decision", name: "submit_recovery_decision", arguments: { decision: "fail" } }],
    }) },
  });
}

for (const [mode, reason] of [["budget", "read_budget_exceeded"], ["duplicate", "duplicate_call_identity"], ["mixed", "mixed_read_and_decision"]] as const) {
  test(`${mode}: an evidence-read failure cannot become a planRevision field correction or restart recovery`, async () => {
    let readFailure: AppError | undefined;
    try { await badReadResponse(mode); } catch (error) { readFailure = error as AppError; }
    assert.ok(readFailure instanceof AppError);
    assert.equal(readFailure.details?.recoveryStage, "evidence_read");
    assert.equal(readFailure.details?.reason, reason);
    assert.equal(readFailure.details?.recoveryEvidenceReadFailure, true);
    const database = new AppDatabase(":memory:");
    const root = await mkdtemp(join(tmpdir(), "recovery-read-failure-"));
    let attempts = 0;
    try {
      const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root,
        assessmentMode: "advisory", maxSteps: 3, compiledPlan: singleStepTestPlanner,
        assessorFactory: () => ({ assess: async input => {
          const approved = await approvingTestAssessor().assess(input);
          return { ...approved, approved: false, feedback: "Repair the incomplete explanation.",
            criteria: approved.criteria.map(criterion => ({ ...criterion, satisfied: false })),
            failedBoundary: { stepId: input.step.id, suggestedRepairShape: "revise_plan", missingEvidenceKinds: [],
              violatedSkillRequirements: [], reusableEvidenceRefs: [] } };
        } }),
        recoveryPlannerFactory: () => ({ decide: async () => { attempts++; throw readFailure; } }),
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({
          content: "The supplied explanation remains incomplete.", finishReason: "stop", toolCalls: [],
        }) }),
      });
      const run = await runs.execute("owner", "Explain the supplied statement clearly.");
      const events = await runs.events("owner", run.id);
      assert.equal(run.status, "failed");
      assert.equal(attempts, 1, "read protocol failure must not consume three full proposal attempts");
      assert.equal(events.filter(event => event.type === "recovery.proposal_attempt_started").length, 1);
      assert.equal(events.filter(event => event.type === "recovery.proposal_rejected").length, 0);
      const rejected = events.filter(event => event.type === "recovery.evidence_read_rejected");
      assert.equal(rejected.length, 1);
      assert.equal(rejected[0]!.data.reason, reason);
      assert.equal(rejected[0]!.data.stage, "evidence_read");
      assert.ok(!JSON.stringify(rejected).includes("historical evidence"));
    } finally { await database.close(); await rm(root, { recursive: true, force: true }); }
  });
}
