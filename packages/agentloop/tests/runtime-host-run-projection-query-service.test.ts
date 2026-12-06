import assert from "node:assert/strict";
import test from "node:test";
import { RuntimeHostRunProjectionQueryService } from "../src/runtime/runtime-host-run-projection-query-service.ts";
import { INTERNAL_OUTPUT_WITHHELD } from "../src/runtime/internal-runtime-markup.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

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
    const runs = new RunService({ database, skills: new SkillService(database), assessmentMode: "auto_approve",
      plannerFactory: () => singleStepTestPlanner(),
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
