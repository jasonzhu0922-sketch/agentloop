import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppDatabase, runtimePersistence, type ModelAdapter } from "@zhujun/agentloop";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import { model } from "./fixtures/platform-synthetic-model.ts";
import { randomUUID } from "node:crypto";

test("deployed Host preserves live authorization while delegating current work without a model Plan", async () => {
  const root = await mkdtemp(join(tmpdir(), "goal-host-")), db = new AppDatabase(":memory:"), state = runtimePersistence(db);
  const binding = { agentId: "goal-agent", releaseId: "r1", runtimeId: "goal-host", storageDomainId: "goal-domain", protocolVersion: 2 as const };
  let authorizationChecks = 0, planningCalls = 0;
  const requests: string[][] = [];
  const adapter: ModelAdapter = { limits: model.limits, complete: async input => {
    requests.push([input.phase, ...input.tools.map(t => t.name)]);
    if (input.tools.some(t => t.name === "submit_first_decision")) return { content: "", finishReason: "tool_calls",
      toolCalls: [{ id: "greeting", name: "submit_first_decision", arguments: { output: "Hello!" } }] };
    if (input.tools.some(tool => tool.name === "submit_outcome_plan")) planningCalls++;
    return model.complete(input);
  } };
  let runtime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined;
  try {
    runtime = await createAgentRuntime({ runtimeId: binding.runtimeId, state, catalogue: db, namespace: "goal-host",
      workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
      skillOptions: { skillDirectories: [], packageStoreRoot: join(root, "skills") },
      runOptions: { modelFactory: () => adapter, modelKeys: ["fixture"], requireExplicitModel: true, assessmentMode: "advisory", assessorFactory: () => ({ assess: async input => ({
          id: randomUUID(), planId: input.planId, stepId: input.step.id, attempt: input.attempt, approved: true,
          criteria: input.step.successCriteria.map(criterion => ({ criterionId: criterion.id, targetId: criterion.targetId,
            blocking: criterion.blocking ?? true, satisfied: true, rationale: "Explicit Host fixture assessment", evidenceRefs: ["candidateOutput"] })),
          skills: [], evidenceDigest: "host-fixture", feedback: "", createdAt: Date.now(),
        }) }),
        executionLimits: { maxRounds: 4, maxPlanningCalls: 12, maxStepExecutions: 8 } },
      maxConcurrentRuns: 1, attachmentToken: "unused", resourceImporter: () => ({ importForRun: async () => [] }),
      module: { manifest: { schema: "agentloop.agentManifest/v1", agentId: binding.agentId, displayName: "Goal Agent", description: "Goal boundary", capabilities: [] }, prepare: () => ({}) },
      deployment: { ...binding, endpoint: "http://fixture", serviceTokenEnv: "FIXTURE", modelKeys: ["fixture"], capabilities: [] },
      release: { schema: "agentloop.agentRelease/v1", agentId: binding.agentId, releaseId: "r1", module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "none", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] },
      authorize: async () => { authorizationChecks++; },
    });
    await runtime.history.worker?.close();
    const accepted = await runtime.host.dispatch({ schema: "agentloop.runtimeDispatch/v2", binding,
      subject: { tenantId: "tenant", userId: "user" }, assignmentId: "greeting", dispatchKey: "greeting-1",
      conversationId: "greeting", input: "Reply with a greeting.", allowDangerousTools: false, requestedModelKey: "fixture", resourceRefs: [] });
    await runtime.runs.whenRunIdle(accepted.remoteRunId);
    const owner = (await state.records.find("runs", { id: accepted.remoteRunId }))[0]!.owner_user_id;
    const run = await runtime.runs.get(owner, accepted.remoteRunId);
    assert.equal(run.status, "completed", JSON.stringify((await runtime.runs.events(owner, accepted.remoteRunId)).filter(event => /failed/.test(event.type))));
    assert.equal(planningCalls, 0); assert.ok(authorizationChecks > 0);
    assert.equal(requests.length, 1, JSON.stringify(requests));
    const record = (await state.records.find("canonical_run_states", { run_id: accepted.remoteRunId }))[0]!;
    assert.equal(JSON.parse(record.state_json).executionProtocol.orchestration, "goal-execution-v1");
    const steps = await state.records.find("plan_steps");
    assert.ok(steps.some(step => JSON.parse(step.execution_binding_json!).schema === "agentloop.stepExecutionBinding/v2"));
  } finally {
    await runtime?.runs.closeRunEvents(); await runtime?.maintenance.close(); await runtime?.history.close();
    await db.close(); await rm(root, { recursive: true, force: true });
  }
});
