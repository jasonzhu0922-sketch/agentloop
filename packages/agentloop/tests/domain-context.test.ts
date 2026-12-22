import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { createRunPlanningState } from "../src/planning/progressive-plan.ts";
import { executionPlanningOptions } from "../src/planning/goal-execution.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase } from "../src/storage/database.ts";
import { RunRepository } from "../src/storage/repositories/run-repository.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

test("focused Run accepts owner-scoped bounded domain update references idempotently", async t => {
  const database = new AppDatabase(":memory:");
  t.after(async () => { await database.close(); });
  await database.ready();
  const runId = "domain-context-writer";
  const executionLimits = { maxRounds: 8, maxPlanningCalls: 32, maxStepExecutions: 64 };
  await new RunRepository(database).insertRun({ id: runId, ownerUserId: "owner", allowDangerousTools: false,
    input: "query data", createdAt: 1 });
  await new CanonicalRunStateRepository(database).create(createCanonicalRunState({ runId, userInput: "query data", now: 1, planningState: createRunPlanningState(executionPlanningOptions(executionLimits)),
    executionProtocol: { planningDraft: "v2", stepCandidateControl: false, orchestration: "goal-execution-v1", workTransitions: "v1", planAdmission: "progressive-v1",
      domainContext: { mode: "focused-v1", extensionId: "data-agent" } },
    understanding: understandTask({ objective: "query data" }) }));
  const service = new RunService({ decisions: testDecisions, database, executionLimits, skills: new SkillService(database), domainContextMode: "focused",
    domainContextProvider: { extensionId: "data-agent", project: async () => undefined },
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "", toolCalls: [], finishReason: "stop" }) }) });
  const update = { schema: "agentloop.domainContextUpdate/v1" as const, extensionId: "data-agent", runId,
    updateId: "update-1", revision: "r1", scope: { runId }, sourceIds: ["query:amount"],
    recordRef: "data-agent:state:r1", recordDigest: "a".repeat(64) };
  assert.deepEqual(await service.writeDomainContextState("owner", update), { accepted: true });
  assert.deepEqual(await service.writeDomainContextState("owner", update), { accepted: true });
  assert.deepEqual(await service.writeDomainContextState("owner", { ...update, recordRef: "data-agent:state:tampered" }),
    { accepted: false, reason: "update_rejected" });
  assert.equal((await service.writeDomainContextState("other-owner", { ...update, updateId: "update-2", revision: "r2" })).accepted, false);
  assert.equal((await service.writeDomainContextState("owner", { ...update, extensionId: "report-agent", updateId: "update-3" })).accepted, false);
});

