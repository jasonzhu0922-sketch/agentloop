import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunService } from "../src/runtime/run-service.ts";
import { planDiagnostic } from "../src/planning/plan-diagnostics.ts";
import { applyResolverFieldEdits, resolverCheckpointFromEvents, type ResolverCheckpoint } from "../src/runtime/resolver-repair.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

test("Runtime binds the current candidate and rejects a mixture of replacement and edits", () => {
  const checkpoint: ResolverCheckpoint = { revision: 4, basis: "current-authority", candidate: { relation: "new_goal" },
    diagnostics: [planDiagnostic("relation", "new_goal", "reconsider the current semantic decision")] };
  const replacement = { replacement: { relation: "correct_prior", targetGoalCandidateId: "candidate-1" } };
  assert.deepEqual(applyResolverFieldEdits(checkpoint, replacement), replacement.replacement);
  const reopened = resolverCheckpointFromEvents([{ type: "conversation.turn.resolution_rejected", data: {
    privateResolverDraft: checkpoint.candidate, candidateRevision: checkpoint.revision,
    resolverBasis: checkpoint.basis, fieldDiagnostics: checkpoint.diagnostics,
  } }], checkpoint.basis);
  assert.ok(reopened);
  assert.deepEqual(applyResolverFieldEdits(reopened, replacement), replacement.replacement);
  assert.throws(() => applyResolverFieldEdits(checkpoint, { ...replacement, expectedRevision: 3 }), /only edits|either edits/);
  assert.throws(() => applyResolverFieldEdits(checkpoint, { ...replacement, edits: [{ pointer: "/relation", value: "new_goal" }] }), /either edits/);
});

test("a rejected semantic proposal can replace its uncommitted dependent decisions and is fully rebound", async () => {
  const root = await mkdtemp(join(tmpdir(), "resolver-decision-replacement-"));
  const databasePath = join(root, "runtime.db");
  let database = new AppDatabase(databasePath);
  const seedGoal = "Summarize instrument observations for device A on 2025-01-02.";
  const correction = "For that observation, use the device_code field for device A.";
  let phase: "seed" | "correction" = "seed";
  let resolverCalls = 0;
  let plannerCalls = 0;
  let rejectedRunId: string | undefined;
  try {
    const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot: root, skills: new SkillService(database),
      timeZone: "UTC", clock: () => Date.parse("2026-12-15T12:00:00Z"),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (!request.runId.startsWith("conversation-turn:")) return { content: "10 observations.", finishReason: "stop", toolCalls: [] };
        resolverCalls++;
        if (phase === "seed") return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "seed", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: seedGoal,
          taskIntent: { fileRequests: [], operation: "lookup" },
          evidenceStrategy: "none", userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          timeRequirements: [{ kind: 'interval', expression: "2025-01-02", period: "2025-01-02" }],
        } }] };
        const context = JSON.parse(request.runtimeContext!.content.split("\n")[1]);
        const candidate = context.priorGoalCandidates.find((item: any) => item.input === seedGoal);
        assert.ok(candidate, "the Runtime should present the matching prior goal candidate");
        if (resolverCalls === 2) {
          const base = {
            mode: "reply", relation: "new_goal", inputs: [], effectiveGoal: "Count device A observations for the selected observation period.",
            taskIntent: { fileRequests: [], operation: "lookup" },
            evidenceStrategy: "none", userConstraints: [],
            memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
            timeRequirements: "invalid",
          };
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "rejected", name: "resolve_conversation_turn", arguments: base }] };
        }
        assert.equal(request.tools[0]?.name, "submit_conversation_turn_correction");
        const correctionTool = request.tools[0]!.inputSchema as any;
        assert.ok(correctionTool.oneOf.some((branch: any) => branch.required.includes("replacement")));
        assert.deepEqual(correctionTool.properties.replacement.properties.requiredCapabilityReferences.default, []);
        assert.equal(correctionTool.properties.replacement.properties.targetGoalCandidateId, undefined);
        const draft = JSON.parse(request.runtimeContext!.promptSections!.sections.find(section => section.key === "resolver.correction")!.content);
        const replacement = {
          ...draft.candidate, mode: "execute", timeRequirements: [{ kind: "interval", expression: "2025-01-02", period: "2025-01-02" }],
          requiredCapabilityReferences: [],
          relation: "correct_prior",
          inputs: [],
          scopeChanges: [{ dimension: "subject", sourceQuote: correction }],
          effectiveGoal: "Count device A observations for the selected period using the corrected device_code field.",
        };
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "replacement", name: "submit_conversation_turn_correction",
          arguments: { replacement } }] };
      } }),
      compiledPlan: () => ({ plan: async task => {
        plannerCalls++;
        if (phase === "seed") return singleStepTestPlanner().plan(task);
        const resolution = task.canonicalState.intent.turnResolution!;
        assert.equal(resolution.relation, "correct_prior");
        assert.equal(resolution.inputs.flatMap(i => i.kind === "result" ? [i.result] : []).length, 0);
        assert.ok(resolution.targetRunId);
        assert.equal(resolution.temporalScope?.startInclusive, "2025-01-02T00:00:00.000Z");
        assert.equal(resolution.temporalScope?.endExclusive, "2025-01-03T00:00:00.000Z");
        assert.equal(resolution.scopeChanges?.[0]?.sourceQuote, correction);
        assert.equal(resolution.effectiveGoal.includes("device_code"), true);
        return singleStepTestPlanner().plan(task);
      } }),
      assessorFactory: () => approvingTestAssessor(),
    });
    const seed = await service.executeConversation("owner", seedGoal);
    assert.equal(seed.status, "completed");
    phase = "correction";
    const run = await service.executeConversation("owner", correction, { conversationId: seed.conversationId });
    rejectedRunId = run.id;
    assert.equal(run.status, "completed");
    assert.match(run.output ?? "", /10 observations/);
    assert.equal(resolverCalls, 3);
    assert.ok(rejectedRunId);
    assert.equal(plannerCalls, 2);
    const events = await service.events("owner", rejectedRunId);
    assert.equal(events.filter(event => event.type === "conversation.turn.resolution_rejected").length, 1);
    assert.equal(events.some(event => event.type === "conversation.turn.resolved"), true);
    assert.equal(events.some(event => event.type === "plan.admitted"), true);
  } finally {
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
});
