import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { prepareBoundResults, boundResultsAvailable, boundResultsComplete, recordBoundResultWindow, withBoundResultContext } from "../src/runtime/bound-result-preparation.ts";
import { createRuntimeResult, unreadRuntimeResultRefs } from "../src/runtime/runtime-result.ts";
import { selectRecoveryResultInputs } from "../src/runtime/recovery-result-selection.ts";
import type { ExecutionPlan, PlanStep } from "../src/planning/contracts.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import type { RuntimeResultRepository } from "../src/runtime/runtime-result-repository.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { ModelStepAssessor } from "../src/planning/assessor.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const record = (value: unknown) => createRuntimeResult({ kind: "tool", producer: { runId: "r", planId: "p", stepId: "source", toolCallId: "source" }, value, publication: { status: "committed" } });
const scope = (records: ReturnType<typeof record>[]) => {
  const step = { id: "repair", dependencies: [], executionBinding: { inputResultRefs: records.map(r => r.ref) } } as unknown as PlanStep;
  const plan = { id: "p", runId: "r", version: 2, steps: [step] } as ExecutionPlan;
  const repository = { readAuthorized: async (input: any) => input.runId === "r" && input.planId === "p" && input.stepId === "repair" && input.actorUserId === "owner"
    ? records.find(r => r.ref.resultId === input.resultId) : undefined };
  return { step, plan, repository, actorUserId: "owner", origin: "runtime_input" as const };
};

test("input preparation bounds escaped text and JSON, records exact windows and source coverage, and rechecks resumed versions", async () => {
  const text = record('"\\\n'.repeat(2400));
  const json = record({ schema: "agentloop.jsonRead/v1", path: "data.json", queries: [{ sourcePointer: "/rows", sourceRange: "/rows[0:2]", offset: 0, returned: 2, totalItems: 100, nextOffset: 2, value: [1, 2] }] });
  const input = scope([text, json]);
  const prepared = await prepareBoundResults({ ...input, budgetCharacters: 5000 });
  assert.ok(JSON.stringify(prepared).length <= 5000);
  assert.equal(prepared.entries[0].complete, false);
  assert.equal(prepared.entries[0].truncated, true);
  assert.equal(prepared.entries[0].windows[0].content, text.payload.content.slice(0, prepared.entries[0].nextCharacterOffset));
  assert.deepEqual((prepared.entries[1].sourceCoverage as any).queries[0], { sourcePointer: "/rows", sourceRange: "/rows[0:2]", offset: 0, returned: 2, totalItems: 100, nextOffset: 2 });
  assert.equal(boundResultsComplete(prepared), false);
  assert.equal(boundResultsAvailable(prepared), true);
  assert.match(withBoundResultContext({ phase: "execution", content: "context" }, prepared).content, /bound_result_inputs/);
  const changed = { ...text, payload: { ...text.payload, sha256: "0".repeat(64) } };
  const corrupt = await prepareBoundResults({ ...input, repository: { readAuthorized: async () => changed } });
  assert.ok(corrupt.entries.every(entry => entry.integrity === "unavailable"));
  const unauthorized = await prepareBoundResults({ ...input, actorUserId: "other" });
  assert.ok(unauthorized.entries.every(entry => entry.integrity === "unavailable"));
  assert.equal(boundResultsAvailable(unauthorized), false);
  assert.equal(boundResultsAvailable({ ...prepared, entries: prepared.entries.map(entry => ({ ...entry, windows: [] })) }), false);
  const replacement = record("new version");
  const resumed = await prepareBoundResults(scope([replacement]));
  assert.notEqual(resumed.bindingDigest, prepared.bindingDigest);
  assert.equal(resumed.entries[0].version, replacement.payload.sha256);
  await assert.rejects(prepareBoundResults({ ...input, budgetCharacters: 1 }), /metadata exceeds/);
});

test("assessment pagination requires contiguous exact root windows; pointer or last-page-only reads never claim full consumption", async () => {
  const source = record("x".repeat(6500));
  const input = scope([source]);
  const prepared = await prepareBoundResults({ ...input, origin: "assessment_evidence", budgetCharacters: 8000 });
  assert.equal(boundResultsComplete(prepared), false);
  const tool = createResultTool(input.repository as unknown as RuntimeResultRepository);
  const grant = createCapabilityGrant({ actorUserId: "owner", runId: "r", planId: "p", stepId: "repair", depth: 0, allowedToolNames: ["read_result"], allowedSkillIds: [] });
  const offset = prepared.entries[0].nextCharacterOffset!;
  const args = { resultId: source.ref.resultId, characterOffset: offset, characterLimit: 6500 - offset };
  const value = await tool.execute({ grant }, tool.parse(args));
  await recordBoundResultWindow(input.repository, prepared, { ...args, pointer: "/fake" }, value);
  assert.equal(boundResultsComplete(prepared), false);
  await recordBoundResultWindow(input.repository, prepared, args, value);
  assert.equal(boundResultsComplete(prepared), true);
  assert.ok(JSON.stringify(prepared).length <= 8000);
  const bindings = [{ schema: "agentloop.resultBinding/v1" as const, result: source.ref, relation: "dependency" as const }];
  const call = (result: unknown) => ({ toolCallId: "read", toolName: "read_result", result: JSON.stringify(result), isError: false });
  assert.equal(unreadRuntimeResultRefs(bindings, [call(value)]).length, 1);
  const first = await tool.execute({ grant }, tool.parse({ resultId: source.ref.resultId, characterLimit: offset }));
  assert.deepEqual(unreadRuntimeResultRefs(bindings, [call(first), call(value)]), []);
  await assert.rejects(recordBoundResultWindow({ readAuthorized: async () => record("changed") }, prepared, args, value), /version changed/);
});

test("automatic repair retains current output identity and latest valid computation provenance without promoting historical diagnostics", () => {
  const make = (n: number, sha: string, valid: boolean) => ({ ...record({ outputBindings: [{ targetId: "target", path: "artifact.png" }], outputArtifacts: [{ targetId: "target", path: "artifact.png", sha256: sha }],
    ...(valid ? { computationReceipt: { schema: "agentloop.commandComputationReceipt/v1", sourceRefs: [{ path: "source.json", sha256: "source" }], facts: { value: 42 } } } : { computationEvidenceFailure: { kind: "invalid_output" } }) }), createdAt: n });
  const old = make(1, "old", true), middle = make(2, "old", true), latest = make(3, "current", false);
  const diagnostic = record({ stderr: "historical diagnostic", outputBindings: [{ targetId: "target", path: "artifact.png" }] });
  assert.deepEqual(selectRecoveryResultInputs([old, middle, latest, diagnostic], new Set(["target"])).map(r => r.ref), [middle.ref]);
  assert.deepEqual(selectRecoveryResultInputs([old, latest], new Set(["other"])), []);
});

for (const { contradictoryCandidate, assessmentReadsTail } of [
  { contradictoryCandidate: false, assessmentReadsTail: false },
  { contradictoryCandidate: true, assessmentReadsTail: false },
  { contradictoryCandidate: false, assessmentReadsTail: true },
]) {
test(`production-shaped repair publishes bounded authorized evidence (contradictory=${contradictoryCandidate}, assessment tail read=${assessmentReadsTail})`, async () => {
  const database = new AppDatabase(":memory:");
  let repairTurns = 0, assessmentCalls = 0, sourceCalls = 0;
  const base = singleStepTestPlanner();
  const runs = new RunService({ database, skills: new SkillService(database), maxSteps: 8, assessmentMode: "model",
    plannerFactory: () => base,
    tools: [{ name: "source_probe", description: "read neutral facts", inputSchema: { type: "object" }, replaySafe: true, executionMode: "parallel", parse: v => v,
      execute: async () => ++sourceCalls === 1 ? "actual-source=42" : { value: 42, version: "current", retainedHistory: "x".repeat(60_000), scope: "confirmed" } },
    { name: "inspect_probe", description: "Inspect current object without rewriting", inputSchema: { type: "object" }, replaySafe: true, executionMode: "parallel", parse: v => v, execute: async () => ({ present: true }) }],
    recoveryPlannerFactory: () => ({ decide: async input => {
      const failed = input.plan!.steps.find(s => s.id === input.failedBoundary!.stepId)!;
      const { repairLeafForFailedBoundary } = await import("../src/runtime/run-service.ts");
      return { actionId: input.action.id, expectedActionRevision: input.action.revision, decision: "revise_plan", rationale: "Repair using admitted sources", evidenceRefs: [],
        planRevision: { schema: "agentloop.outcomePlan/v2", shape: "recovery_patch", goal: input.plan!.goal, selectedSkillIds: [],
          steps: [{ ...repairLeafForFailedBoundary(failed, input.failedBoundary!, input.plan!.version), inputResultRefs: input.availableResults!.filter(r => r.producer.toolName === "source_probe").map(r => r.result) }] } };
    } }),
    planRevisionAssessorFactory: () => ({ assess: async () => ({ approved: true, feedback: "", evidenceRefs: [] }) }),
    assessorFactory: model => ({ assess: async (input, signal, emit) => {
      const approved = await approvingTestAssessor().assess(input);
      if (input.step.role === "repair") {
        assessmentCalls++;
        const evidence = input.evidence.boundResultEvidence!;
        assert.equal(evidence.origin, "assessment_evidence");
        assert.equal(evidence.entries.length, 2);
        assert.ok(evidence.entries.every(e => e.integrity === "verified" && e.producer?.runId === input.runId));
        assert.ok(evidence.entries.some(e => !e.complete), "large payload should remain explicitly partial within the context budget");
        assert.match(JSON.stringify(evidence), /actual-source=42/);
        assert.equal(input.evidence.toolCalls.some(c => c.toolName === "read_result"), false);
        return new ModelStepAssessor(model).assess(input, signal, emit);
      }
      return { ...approved, approved: false, criteria: approved.criteria.map(c => ({ ...c, satisfied: false })), feedback: "Candidate must match source=42",
        failedBoundary: { stepId: input.step.id, suggestedRepairShape: "repair_leaf", missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [] } };
    } }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      const context = request.runtimeContext?.content ?? "";
      if (request.phase === "assessment") {
        const view = JSON.parse(/<assessment_context source="server">\n([^\n]+)\n/.exec(context)![1]);
        assert.equal(view.boundResultEvidence.origin, "assessment_evidence");
        assert.equal(view.boundResultEvidence.entries.length, 2);
        assert.match(JSON.stringify(view.boundResultEvidence), /actual-source=42/);
        if (assessmentReadsTail) {
          const source = view.boundResultEvidence.entries.find((entry: any) => entry.characters > 60_000);
          const read = request.messages.find(message => message.role === "tool" && message.name === "read_result");
          if (!read) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "assessment-tail", name: "read_result", arguments: {
            resultId: source.result.resultId, characterOffset: source.characters - 80, characterLimit: 80,
          } }] };
          assert.equal(read.isError, false);
          assert.match(JSON.parse(read.content).content, /"scope":"confirmed"/);
        }
        const grounded = view.evidence.candidateOutput === (assessmentReadsTail ? "grounded=42;scope=confirmed" : "grounded=42");
        const resultId = view.boundResultEvidence.entries[0].result.resultId;
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `assess-${assessmentCalls}`, name: "submit_assessment", arguments: {
          criteria: view.step.successCriteria.map((c: any) => ({ criterionId: c.id, satisfied: grounded, rationale: "Check candidate against source=42", evidenceRefs: [resultId],
            contractCheck: { status: "valid", rationale: "Compare to current source and user goal" } })),
          skills: [], concernResolutions: [], feedback: grounded ? "Supported" : "Candidate contradicts source=42", failedBoundary: null,
        } }] };
      }
      const prepared = /<bound_result_inputs source="runtime">\n([^\n]+)\n/.exec(context);
      if (prepared) {
        repairTurns++;
        const inputs = JSON.parse(prepared[1]);
        assert.equal(inputs.origin, "runtime_input"); assert.equal(inputs.entries.length, 2);
        assert.match(JSON.stringify(inputs), /actual-source=42/);
        assert.ok(inputs.entries.every((e: any) => e.integrity === "verified"));
        assert.ok(inputs.entries.some((e: any) => !e.complete), "execution context must record the large payload as partial");
        if (repairTurns <= 3) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `other-${repairTurns}`, name: "inspect_probe", arguments: {} }] };
        return { content: contradictoryCandidate && repairTurns === 4 ? "fabricated=99" : assessmentReadsTail ? "grounded=42;scope=confirmed" : "grounded=42", finishReason: "stop", toolCalls: [] };
      }
      if (sourceCalls < 2) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `source-${sourceCalls}`, name: "source_probe", arguments: {} }] };
      return { content: "unresolved", finishReason: "stop", toolCalls: [] };
    } }),
  });
  try {
    const run = await runs.execute("owner", "Explain the supplied source facts");
    assert.equal(run.status, "completed"); assert.equal(repairTurns, contradictoryCandidate ? 5 : 4); assert.equal(assessmentCalls, contradictoryCandidate ? 2 : 1);
    const events = await runs.events("owner", run.id);
    const repaired = (await new PlanRepository(database).getByRun(run.id)).steps.find(s => s.role === "repair" && s.status === "completed")!;
    for (const ref of repaired.executionBinding.inputResultRefs!) assert.ok(repaired.evidence!.publishedResult!.inputs.some(r => r.resultId === ref.resultId));
    const assessment = (await new PlanRepository(database).assessments(repaired.evidence!.boundResultEvidence!.scope.planId)).filter(a => a.stepId === repaired.id).at(-1)!;
    assert.ok(assessment.approved);
    assert.ok(assessment.boundResultAssessment!.evidence.entries.some(entry => !entry.complete && entry.truncated));
    assert.equal(events.filter(e => e.type === "skill.compliance.assessed" && e.data.stepId === repaired.id && e.data.approved === false).length, contradictoryCandidate ? 1 : 0);
    assert.equal(events.some(e => e.type === "tool.completed" && e.data.toolName === "read_result"), false);
    assert.equal(events.filter(e => e.type === "context.history.read" && e.data.origin === "assessment_model_read").length, assessmentReadsTail ? 1 : 0);
    assert.equal(events.some(e => e.type === "context.history.read" && e.data.origin === "execution_model_read"), false);
    assert.equal(events.some(e => e.type === "candidate.dependency_results_unread"), false);
    assert.ok(events.some(e => e.type === "terminal.delivery_committed"));
    const firstPrepared = events.findIndex(e => e.type === "runtime.bound_results.prepared" && e.data.origin === "runtime_input" && (e.data.entries as any[]).length === 2);
    const nextModel = events.findIndex((e, i) => i > firstPrepared && e.type === "model.request.started" && e.data.phase === "execution");
    assert.ok(firstPrepared >= 0 && nextModel > firstPrepared);
  } finally { await database.close(); }
});
}
