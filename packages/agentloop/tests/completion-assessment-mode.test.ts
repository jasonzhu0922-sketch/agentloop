import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { RunRepository } from "../src/storage/repositories/run-repository.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { AutoApprovedStepAssessor } from "../src/planning/assessor.ts";
import type { StepAssessmentInput } from "../src/planning/contracts.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const goal = "Explain the completed result.";

function resolverCall() {
  return {
    id: "resolve", name: "resolve_conversation_turn", arguments: {
      mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal,
      evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] },
      userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
      taskIntent: { deliverables: [], operation: "analysis" },
    },
  };
}

function planner() {
  return () => ({ plan: async () => ({
    goal, selectedSkillIds: [], steps: [{ id: "answer", objective: goal, targetIds: ["answer"], dependencies: [], skillIds: [],
      requiredCapabilities: [], successCriteria: [{ id: "answer", description: goal, source: "task" }] }],
  }) });
}

function model(onAssessment: () => void) {
  return {
    limits: TEST_MODEL_LIMITS,
    complete: async (request: { runId: string; phase: string; tools?: readonly { name: string; inputSchema: any }[] }) => {
      if (request.runId.startsWith("conversation-turn:")) {
        return { content: "", finishReason: "tool_calls" as const, toolCalls: [resolverCall()] };
      }
      if (request.phase === "assessment") {
        onAssessment();
        const schema = request.tools?.find(tool => tool.name === "submit_assessment")?.inputSchema as any;
        const count = schema?.properties?.criteria?.minItems ?? 1;
        return { content: "", finishReason: "tool_calls" as const, toolCalls: [{
          id: "assessment", name: "submit_assessment", arguments: {
            criteria: Array.from({ length: count }, () => ({ satisfied: true, rationale: "The answer is present.",
              contractCheck: { status: "valid", rationale: "It evaluates the user request." } })),
            feedback: "", repairPrerequisite: "existing_evidence",
          },
        }] };
      }
      return { content: "The completed result is available.", finishReason: "stop" as const, toolCalls: [] };
    },
  };
}

test("new Runs assess the result set with the model by default", async () => {
  const database = new AppDatabase(":memory:");
  try {
    let assessmentCalls = 0;
    const runs = new RunService({ database, skills: new SkillService(database), plannerFactory: planner(),
      modelFactory: () => model(() => { assessmentCalls += 1; }) });
    const run = await runs.executeConversation("owner", goal);
    assert.equal(run.status, "completed");
    assert.equal(assessmentCalls, 1);
    const plan = await new PlanRepository(database).getByRun(run.id);
    const assessment = (await new PlanRepository(database).assessments(plan.id))[0];
    assert.equal(assessment?.assessmentMethod, "model");
    assert.equal(assessment?.approvalPolicy, undefined);
    const events = await runs.events("owner", run.id);
    const assessed = events.find(event => event.type === "skill.compliance.assessed")!;
    assert.equal(assessed.data.approvalPolicy, "assessed");
    assert.equal(assessed.data.skillQaPerformed, false);
    const candidate = events.find(event => event.type === "candidate.approved")!;
    assert.equal(candidate.data.approvalPolicy, "assessed");
    assert.equal(candidate.data.assessmentMethod, "model");
    assert.equal(candidate.data.skillQaPerformed, false);
    assert.equal((await new CanonicalRunStateRepository(database).get(run.id)).assessmentMode, "model");
  } finally {
    await database.close();
  }
});

test("the injected result assessor runs under the default model assessment policy", async () => {
  const database = new AppDatabase(":memory:");
  try {
    let assessmentCalls = 0;
    const runs = new RunService({ database, skills: new SkillService(database), plannerFactory: planner(),
      assessorFactory: () => ({ assess: async input => { assessmentCalls += 1; return approvingTestAssessor().assess(input); } }),
      modelFactory: () => model(() => { throw new Error("injected assessor owns this test"); }) });
    const run = await runs.executeConversation("owner", goal);
    assert.equal(run.status, "completed");
    assert.equal(assessmentCalls, 1);
    assert.equal((await new CanonicalRunStateRepository(database).get(run.id)).assessmentMode, "model");
  } finally {
    await database.close();
  }
});

test("automatic approval requires the admitted contract to evaluate a file delivery fact", async () => {
  const input = {
    runId: "automatic-artifact", planId: "plan", attempt: 1, skills: [],
    step: { id: "artifact", executionBinding: {}, successCriteria: [{
      id: "artifact_path", description: "Artifact exists", source: "task", blocking: true,
    }] },
    evidence: { candidateOutput: "The artifact is ready.", toolCalls: [], modelSteps: 1 },
  } as unknown as StepAssessmentInput;
  await assert.rejects(new AutoApprovedStepAssessor().assess(input), /re-admission is required/);
});

test("model assessment remains available as a Run-pinned opt-in", async () => {
  const database = new AppDatabase(":memory:");
  try {
    let assessmentCalls = 0;
    const runs = new RunService({ assessmentMode: "model", database, skills: new SkillService(database), plannerFactory: planner(),
      modelFactory: () => model(() => { assessmentCalls += 1; }) });
    const run = await runs.executeConversation("owner", goal);
    assert.equal(run.status, "completed");
    assert.equal(assessmentCalls, 1);
    assert.equal((await new CanonicalRunStateRepository(database).get(run.id)).assessmentMode, "model");
  } finally {
    await database.close();
  }
});

test("a persisted legacy Run cannot acquire automatic approval during an upgrade", async () => {
  const database = new AppDatabase(":memory:");
  try {
    const repository = new CanonicalRunStateRepository(database);
    const current = createCanonicalRunState({ runId: "legacy-run", userInput: goal, understanding: understandTask({ objective: goal }), now: 1 });
    const { assessmentMode: _assessmentMode, ...legacy } = current;
    await new RunRepository(database).insertRun({ id: legacy.runId, ownerUserId: "owner", allowDangerousTools: false, input: goal, createdAt: 1 });
    await repository.create(legacy);
    await assert.rejects(repository.commit({ expectedRevision: legacy.revision, state: {
      ...legacy, assessmentMode: "auto_approve", revision: legacy.revision + 1, updatedAt: 2,
    }, reason: "host_upgrade" }), /cannot change its completion assessment mode/);
  } finally {
    await database.close();
  }
});
