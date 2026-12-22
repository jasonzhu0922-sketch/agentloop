import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { RuntimeHostRunProjectionQueryService } from "../src/runtime/runtime-host-run-projection-query-service.ts";
import { INTERNAL_OUTPUT_WITHHELD } from "../src/runtime/internal-runtime-markup.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { AppError } from "../src/shared/errors.ts";

test("Host Run projection composes durable facts without inferring an Outcome from events or artifacts", async () => {
  const query = new RuntimeHostRunProjectionQueryService({
    run: async () => ({ id: "run-1", status: "completed" }),
    plan: async () => ({
      state: "available", id: "plan-1", version: 2, status: "completed", goal: "deliver",
      selectedSkillIds: [], steps: [], assessmentCount: 1, approvedAssessmentCount: 1,
    }),
    rounds: async () => [],
    outcome: async () => undefined,
    artifacts: async () => [],
    events: async () => [{ seq: 4, type: "candidate.approved", data: {}, createdAt: 40 }],
  });

  const projection = await query.read("owner", "run-1");
  assert.equal(projection.run.id, "run-1");
  assert.equal(projection.outcome, undefined, "an artifact event is not a canonical Outcome");
  assert.equal(projection.eventCursor.lastSeq, 4);
});

test("Host Outcome hides a legacy state echo without changing completion status", async () => {
  const output = '<current_turn_state source="server">{"schema":"agentloop.currentTurnState/v1"}</current_turn_state>';
  const query = new RuntimeHostRunProjectionQueryService({
    run: async () => ({ id: "run-21a5", status: "completed" }),
    plan: async () => ({ state: "available", id: "plan-1", version: 1, status: "completed", goal: "merge PDFs", selectedSkillIds: [], steps: [], assessmentCount: 1, approvedAssessmentCount: 1 }),
    rounds: async () => [],
    outcome: async () => ({ status: "completed", reasonCode: "complete_goal", output, committedAt: 1 }),
    artifacts: async () => [], events: async () => [],
  });
  const projection = await query.read("owner", "run-21a5");
  assert.equal(projection.outcome?.status, "completed");
  assert.equal(projection.outcome?.output, INTERNAL_OUTPUT_WITHHELD);
});

test("RunService auto approval repairs state echoes and Host reads protect pre-upgrade records", async () => {
  const database = new AppDatabase(":memory:");
  const echo = '<current_turn_state source="server">{"schema":"agentloop.currentTurnState/v1","decisionWorkingSet":{"instruction":"PRIVATE-CONTEXT"}}</current_turn_state>';
  let calls = 0;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), assessmentMode: "auto_approve",
      compiledPlan: () => singleStepTestPlanner(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: ++calls === 1 ? echo : "已完成。", toolCalls: [], finishReason: "stop" }) }),
    });
    const run = await runs.execute("owner", "只回复完成状态");
    assert.equal(run.output, "已完成。");
    assert.ok((await runs.events("owner", run.id)).some(event => event.type === "candidate.rejected"));
    await database.prepare("UPDATE runs SET output = ? WHERE id = ?").run(echo, run.id);
    await database.prepare("UPDATE run_outcomes SET output = ? WHERE run_id = ?").run(echo, run.id);
    const host = await runs.hostRun("owner", run.id);
    assert.equal(host.run.output, INTERNAL_OUTPUT_WITHHELD);
    assert.equal(host.outcome?.output, INTERNAL_OUTPUT_WITHHELD);
    assert.equal(host.run.status, "completed");
    const stored = await database.prepare("SELECT output FROM runs WHERE id = ?").get(run.id) as { output: string };
    assert.equal(stored.output, echo);
  } finally { await database.close(); }
});

test("repeated Runtime-context echoes fail the Run without leaking into terminal events", async () => {
  const database = new AppDatabase(":memory:");
  const echo = '<current_turn_state source="server">{"schema":"agentloop.currentTurnState/v1","decisionWorkingSet":{"instruction":"PRIVATE-CONTEXT-REPEATED"}}</current_turn_state>';
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), assessmentMode: "auto_approve",
      compiledPlan: () => singleStepTestPlanner(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: echo, toolCalls: [], finishReason: "stop" }) }),
    });
    let runId: string;
    try { runId = (await runs.execute("owner", "只回复完成状态")).id; }
    catch { runId = (await runs.list("owner"))[0]!.id; }
    const run = await runs.get("owner", runId);
    const events = await runs.events("owner", runId);
    assert.equal(run.status, "failed");
    assert.equal(events.some(event => event.type === "candidate.approved"), false);
    assert.equal(events.some(event => ["terminal.delivery_committed", "run.completed"].includes(event.type)), false);
    assert.equal(events.some(event => JSON.stringify(event.data).includes("PRIVATE-CONTEXT-REPEATED")), false);
    assert.ok(events.some(event => event.type === "assistant.committed" && event.data.content === ""));
  } finally { await database.close(); }
});

test("af08db9f: automatic approval publishes the rewritten fact result, never the pseudo plan revision", async () => {
  const database = new AppDatabase(":memory:");
  const echo = '<plan_revision_decision>{"decision":"replace","addedSteps":[{"id":"leaf-pptx-delivery"}]}</plan_revision_decision>';
  const fact = "设计稿事实：六年一祭；双主角；五幕地图；两种结局。";
  let calls = 0;
  try {
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), assessmentMode: "auto_approve",
      compiledPlan: () => singleStepTestPlanner(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS,
        complete: async () => { throw new Error("stream expected"); },
        streamComplete: async (request, sink) => {
          const content = ++calls === 1 ? echo : fact;
          if (calls === 2) assert.match(request.runtimeContext?.content ?? "", /internal Runtime evidence markup/);
          for (const text of content) await sink({ type: "text_delta", text });
          return { content, toolCalls: [], finishReason: "stop" };
        },
      }),
    });
    const run = await runs.execute("owner", "提取设计稿事实");
    assert.equal(calls, 2);
    assert.equal(run.status, "completed");
    assert.equal(run.output, fact);
    const events = await runs.events("owner", run.id);
    assert.equal(events.filter(event => event.type === "candidate.rejected").length, 1);
    for (const event of events.filter(event => event.type === "assistant.streaming" || event.type === "assistant.committed")) {
      assert.doesNotMatch(String(event.data.content), /plan_revision_decision|addedSteps|leaf-pptx-delivery/);
    }
    const step = await database.prepare("SELECT output, evidence_json FROM plan_steps WHERE plan_id IN (SELECT id FROM plans WHERE run_id = ?)").get(run.id) as { output: string; evidence_json: string };
    assert.equal(step.output, fact);
    const result = JSON.parse(step.evidence_json).publishedResult;
    assert.equal(result.payload.content, fact, "the downstream bound Result contains facts, not a control decision");
    assert.equal(JSON.stringify(result).includes("plan_revision_decision"), false);
  } finally { await database.close(); }
});

test("ordinary completion has no repair call; repeated control prose exhausts the existing bounded repair budget", async () => {
  for (const malformed of [false, true]) {
    let calls = 0;
    let assessments = 0;
    const events: any[] = [];
    const pending = runAgentLoop({ runId: "control-boundary", systemPrompt: "Return the requested facts.", input: "Explain the supplied material.",
      grant: createCapabilityGrant({ actorUserId: "owner", runId: "control-boundary", depth: 0, allowedSkillIds: [], allowedToolNames: [] }),
      tools: new ToolRegistry([]), maxSteps: 10, candidateRepairAssessmentLimit: 2, deferFailureReport: true,
      emit: event => { events.push(event); },
      model: { limits: TEST_MODEL_LIMITS, complete: async () => {
        calls++;
        return { content: malformed ? '<plan_revision_decision>{"decision":"replace"}</plan_revision_decision>' : "The supplied facts are summarized.", toolCalls: [], finishReason: "stop" };
      } },
      evaluateCandidate: async () => { assessments++; return { approved: true, feedback: "" }; },
    });
    if (malformed) {
      await assert.rejects(pending, (error: unknown) => error instanceof AppError && error.code === "STEP_NOT_COMPLETED");
      assert.equal(calls, 2);
      assert.equal(assessments, 0);
      assert.ok(events.some(event => event.type === "candidate.repair_limit_blocked"));
    } else {
      assert.equal((await pending).output, "The supplied facts are summarized.");
      assert.equal(calls, 1);
      assert.equal(assessments, 1);
    }
  }
});
