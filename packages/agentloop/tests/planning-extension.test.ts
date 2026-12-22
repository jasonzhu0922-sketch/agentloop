import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PlanningDriver, TaskSpec } from "../src/planning/contracts.ts";
import type { PlanningExtension } from "../src/planning/extensions.ts";
import type { ModelAdapter, ModelInvocation, ModelResponse } from "../src/runtime/contracts.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { approvingTestAssessor } from "./runtime-test-helpers.ts";

test("planning extension context is passed to the normal Planner without admitting a Plan", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-planning-extension-"));
  const database = new AppDatabase(":memory:");
  try {
    const planner = new ContextAssertingPlanner();
    const extension: PlanningExtension = {
      name: "focused-extension",
      beforePlanning: async () => ({
        kind: "planner_context",
        context: {
          schema: "agentloop.planningExtensionContext/v1",
          extensionName: "focused-extension",
          kind: "test_hint",
          content: { templateId: "test-template" },
        },
      }),
    };
    const eventLines: string[] = [];
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      workspaceRoot: workspace,
      modelFactory: () => new StaticModel("extension context output"),
      compiledPlan: () => planner,
      assessorFactory: () => approvingTestAssessor(),
      planningExtensions: [extension],
      runEventLogSink: (line) => eventLines.push(line),
    });

    const run = await runs.execute("owner", "answer with extension context", {
      allowDangerousTools: false,
    });

    assert.equal(run.status, "completed");
    assert.equal(planner.seenContext, true);
    assert.match(run.output ?? "", /extension context output/);
    const decision = (await runs.events("owner", run.id)).find((event) => event.type === "planning.extension.decision");
    assert.equal(decision?.data.kind, "planner_context");
    assert.equal(decision?.data.contextKind, "test_hint");
    assert.equal(decision?.data.templateId, "test-template");
    assert.match(eventLines.find((line) => line.includes("planning.extension.decision")) ?? "", /kind="planner_context"/);
    assert.match(eventLines.find((line) => line.includes("planning.extension.decision")) ?? "", /templateId="test-template"/);
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("planning extension errors fail open to the normal Planner", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-planning-extension-fail-open-"));
  const database = new AppDatabase(":memory:");
  try {
    const extension: PlanningExtension = {
      name: "broken-extension",
      beforePlanning: async () => {
        throw new Error("boom");
      },
    };
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills: new SkillService(database),
      workspaceRoot: workspace,
      modelFactory: () => new StaticModel("planner still ran"),
      compiledPlan: () => new ContextAssertingPlanner(false),
      assessorFactory: () => approvingTestAssessor(),
      planningExtensions: [extension],
    });

    const run = await runs.execute("owner", "answer despite extension failure", {
      allowDangerousTools: false,
    });
    const failedEvent = (await runs.events("owner", run.id)).find((event) => event.type === "planning.extension.failed");

    assert.equal(run.status, "completed");
    assert.equal(failedEvent?.data.extensionName, "broken-extension");
  } finally {
    await database.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("extension observations cannot replace or mutate the Planner decision", async t => {
  const database = new AppDatabase(":memory:");
  t.after(() => database.close());
  const goal = "Produce the requested answer";
  let prepared = 0;
  const runs = new RunService({
    decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY,
      resolver: { descriptor: { ...testDecisions.resolver.descriptor, kind: "deterministic" },
        prepare: view => ({ kind: "proposal", proposal: { control: "resolve_conversation_turn", arguments: {
          mode: "execute", effectiveGoal: view.userText, taskIntent: { operation: "analysis", fileRequests: [] },
          evidenceStrategy: "none", requiredCapabilityReferences: [],
        } } }) },
      planner: { descriptor: { ...testDecisions.planner.descriptor, purposes: ["work_graph"], kind: "deterministic" },
        prepare(view) {
          prepared++;
          assert.equal(view.goal, goal);
          assert.ok(Object.isFrozen(view.facts));
          return { kind: "proposal", proposal: { schema: "agentloop.planDraft/v2",
            leaves: [{ key: "answer", objective: goal, targetIds: [...view.targetIds], execution: { kind: "conversation" } }] } };
        } } },
    database, skills: new SkillService(database), assessmentMode: "auto_approve",
    modelFactory: () => new StaticModel("Completed answer"),
    planningExtensions: [{ name: "observer", async beforePlanning(input) {
      (input.canonicalState.intent as any).userInput = "overwritten";
      return { kind: "none" };
    }, async afterPlanAdmission(input) { (input.proposal as any).goal = "overwritten"; } }],
  });
  const run = await runs.executeConversation("owner", goal);
  assert.equal(prepared, 1);
  assert.equal((await runs.plan("owner", run.id)).plan.goal, goal);
  const events = await runs.events("owner", run.id);
  assert.equal(events.filter(e => e.type === "planning.turn.started").length, 0);
});

class ContextAssertingPlanner implements PlanningDriver {
  seenContext = false;
  private readonly requireContext: boolean;

  constructor(requireContext = true) {
    this.requireContext = requireContext;
  }

  async plan(task: TaskSpec) {
    this.seenContext = (task.planningExtensionContexts?.length ?? 0) > 0;
    if (this.requireContext) assert.equal(this.seenContext, true);
    return {
      goal: task.canonicalState.intent.userInput,
      schema: "agentloop.outcomePlan/v2" as const,
      shape: "single_leaf" as const,
      selectedSkillIds: [],
      steps: [{
        id: "answer",
        objective: task.canonicalState.intent.userInput,
        dependencies: [],
        role: "deliver" as const,
        skillIds: [],
        requiredCapabilities: [],
        evidenceContract: { requiredKinds: ["delivery_receipt" as const], caveatPolicy: "none" as const },
        successCriteria: [{
          id: "answered",
          description: "The direct answer is produced.",
          source: "task" as const,
        }],
      }],
    };
  }
}

class StaticModel implements ModelAdapter {
  readonly limits = { contextWindowTokens: 1_000_000, maxOutputTokens: 8_192 };
  private readonly content: string;

  constructor(content: string) {
    this.content = content;
  }

  async complete(_invocation: ModelInvocation): Promise<ModelResponse> {
    return {
      content: this.content,
      toolCalls: [],
      finishReason: "stop",
    };
  }
}
