import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelStepAssessor, assessmentView, enforceAdmittedAssessment } from "../src/planning/assessor.ts";
import type { StepAssessmentInput } from "../src/planning/contracts.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { deriveDecisionWorkingSet } from "../src/runtime/decision-working-set.ts";
import { AppError } from "../src/shared/errors.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { singleStepTestPlanner } from "./runtime-test-helpers.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { RuntimeResultRepository } from "../src/runtime/runtime-result-repository.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";

const limits = { contextWindowTokens: 100_000, maxOutputTokens: 8_192 };
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/assessment-evidence/${name}.json`, import.meta.url), "utf8"));
function inputFor(name = "pointer"): StepAssessmentInput {
  const data = fixture(name);
  const input = {
    runId: data.provenance.runId, planId: "fixture-plan", attempt: 1,
    canonicalState: createCanonicalRunState({ runId: data.provenance.runId, userInput: "Explain the observed result.",
      understanding: understandTask({ objective: "Explain the observed result." }), now: 1 }),
    step: { id: "fixture-step", role: "produce", dependencies: [], requiredFacts: [],
      objective: "Explain the observed result.", executionBinding: { schema: "agentloop.stepExecutionBinding/v1", targetIds: [] },
      successCriteria: [{ id: "answer", description: "Explain the observed result.", source: "task", verification: "model_judged", blocking: true }] },
    skills: [], evidence: { candidateOutput: "The observation is retained; the requested operation has not succeeded.", modelSteps: 1,
      toolCalls: data.toolCalls.map(({ originalSeq, ...call }: any) => call) },
  } as unknown as StepAssessmentInput;
  return { ...input, decisionWorkingSet: {
    schema: "agentloop.decisionWorkingSet/v1", items: [], evidenceInventory: [], currentEvidence: [],
    evidenceReferenceScope: { runId: input.runId, planId: input.planId, stepId: input.step.id },
    evidenceReferences: input.evidence.toolCalls.map((call, i) => ({ ref: `@e${i + 1}`, toolCallId: call.toolCallId,
      ...(call.resultRef ? { resultId: call.resultRef.resultId } : {}) })),
  } } as unknown as StepAssessmentInput;
}
function response(input: StepAssessmentInput, ref: string, satisfied = false): any {
  return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "submit", name: "submit_assessment", arguments: {
    criteria: input.step.successCriteria.map(c => ({ criterionId: c.id, satisfied, rationale: "Preserve the observed operation outcome.",
      evidenceRefs: [ref], contractCheck: { status: "valid", rationale: "Requested result." } })),
    skills: [], claimDependencies: [{ claimId: "observation", claim: "The receipt records the observed outcome.", material: true,
      status: "supported", evidenceRefs: [ref], scope: { description: "Requested scope", evidenceRefs: ["canonicalIntent"] }, versions: [] }],
    concernResolutions: [], feedback: "The requested operation is incomplete.", failedBoundary: null,
  } }] };
}
function context(invocation: any): any {
  return JSON.parse(invocation.runtimeContext.content.split('<assessment_context source="server">\n')[1].split("\n</assessment_context>")[0]);
}

test("formal Assessor keeps canonical intent readable and the nested copy encoded without changing evidence authority", async () => {
  const input = inputFor("alias");
  const before = structuredClone(input);
  const observed = await new ModelStepAssessor({ limits, async complete(invocation) {
    const view = context(invocation);
    assert.deepEqual(view.canonicalIntent, input.canonicalState.intent);
    assert.deepEqual(view.canonicalRunState.intent,
      { schema: "agentloop.assessmentEvidenceReference/v1", ref: "#/canonicalIntent" });
    assert.equal(view.assessmentPolicy.boundary, "user_request_match");
    assert.ok(view.evidenceReferenceContract.contextReferences.includes("canonicalIntent"));
    assert.ok(!view.evidenceReferenceContract.contextReferences.includes("#/canonicalIntent"));
    assert.equal(view.assessmentPolicy.scope, "user_delivery");
    const submission = response(input, "@e10");
    return submission;
  } }).assess(input);
  assert.equal(observed.approved, false);
  assert.deepEqual(observed.claimDependencies![0]!.scope.evidenceRefs, ["canonicalIntent"]);
  assert.deepEqual(observed.claimDependencies![0]!.evidenceRefs, [input.evidence.toolCalls[9]!.resultRef!.resultId]);
  assert.deepEqual(input, before);
});

test("original @e10 shape resolves to its bound Result and retains submitted identity", async () => {
  const input = inputFor("alias"), call = input.evidence.toolCalls[9]!;
  let seenContract: unknown;
  const result = await new ModelStepAssessor({ limits, async complete(invocation) {
    seenContract = context(invocation).evidenceReferenceContract;
    return response(input, "@e10");
  } }).assess(input);
  assert.ok(seenContract);
  assert.deepEqual(result.claimDependencies![0]!.evidenceRefs, [call.resultRef!.resultId]);
  assert.equal(result.approved, false);
  assert.ok((result as any).evidenceReferenceAudit.resolutions.some((r: any) => r.submittedReference === "@e10"
    && r.canonicalReference === call.resultRef!.resultId && r.toolCallId === call.toolCallId));
});

test("original encoding pointer rejection supplies an exact source, then repairs without business execution", async () => {
  const input = inputFor(), call = input.evidence.toolCalls[1]!;
  let turns = 0;
  const result = await new ModelStepAssessor({ limits, async complete(invocation) {
    turns++;
    if (turns === 1) {
      const result = response(input, call.resultRef!.resultId);
      result.toolCalls[0].arguments.criteria[0].evidenceRefs = [fixture("pointer").rejectedReference];
      return result;
    }
    const directive = JSON.parse(invocation.runtimeContext!.content.split("<runtime_directive>\n")[1]!.split("\n</runtime_directive>")[0]!);
    const details = directive.assessmentRepair.validationDetails;
    assert.equal(details.referenceError, "encoding_pointer_not_citable");
    assert.equal(details.field, "criteria[0].evidenceRefs[0]");
    assert.ok(details.allowedReferences.includes(call.resultRef!.resultId));
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "repair", name: "repair_assessment", arguments: {
      path: "/criteria/0/evidenceRefs/0", replacementJson: JSON.stringify(call.resultRef!.resultId),
    } }] };
  } }).assess(input);
  assert.equal(turns, 2);
  assert.equal(result.approved, false);
  assert.deepEqual(result.claimDependencies![0]!.evidenceRefs, [call.resultRef!.resultId]);
});

test("authorized assessment history reads add their Runtime-owned source, not body-declared identities", async () => {
  const input = inputFor(), sources: any[] = [];
  const historical = { resultId: "rr_613bf0cd-4c75-4ec3-853b-e930b762b820", toolCallId: "historic-call",
    producer: { runId: input.runId, planId: input.planId, stepId: "prior-step" },
    read: { resultId: "rr_613bf0cd-4c75-4ec3-853b-e930b762b820", view: "result", pointer: "/stdout" } };
  let reads = 0, turns = 0;
  const withReads = { ...input, contextReads: { sources,
    definitions: [{ name: "read_result", description: "Read authorized history", inputSchema: { type: "object" } }],
    async execute() { reads++; sources.push(historical); return JSON.stringify({ content: "observed receipt", sourceResultRef: { resultId: "forged-body-id" } }); },
  } } as StepAssessmentInput;
  const result = await new ModelStepAssessor({ limits, async complete() {
    if (++turns === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "read_result", arguments: { resultId: historical.resultId, pointer: "/stdout" } }] };
    return response(input, historical.resultId);
  } }).assess(withReads);
  assert.equal(reads, 1);
  assert.equal(enforceAdmittedAssessment(withReads, result).approved, false);
  assert.ok((result as any).evidenceReferenceAudit.resolutions.some((r: any) => r.resultId === historical.resultId && r.producer.stepId === "prior-step"));
});

for (const type of ["call", "result", "alias"] as const) {
  test(`authorized ${type} identities preserve the source and cannot approve an incomplete result`, async () => {
    const input = inputFor(), call = input.evidence.toolCalls[1]!;
    const ref = type === "call" ? call.toolCallId : type === "result" ? call.resultRef!.resultId : "@e2";
    const before = structuredClone(input);
    const result = await new ModelStepAssessor({ limits, async complete() { return response(input, ref); } }).assess(input);
    assert.deepEqual(input, before);
    assert.equal(result.approved, false);
    assert.deepEqual(result.claimDependencies![0]!.evidenceRefs, [type === "call" ? call.toolCallId : call.resultRef!.resultId]);
    const admitted = enforceAdmittedAssessment(input, result);
    assert.deepEqual(admitted.evidenceReferenceAudit!.resolutions.slice(0, result.evidenceReferenceAudit!.resolutions.length),
      result.evidenceReferenceAudit!.resolutions);
  });
}

for (const [scenario, reason] of [
  ["unknown_alias", "unknown_alias"], ["unexecuted", "unbound_alias"], ["wrong_pair", "call_result_mismatch"],
  ["cross_run", "out_of_scope_alias"], ["cross_plan", "out_of_scope_alias"], ["cross_step", "out_of_scope_alias"],
  ["no_scope", "unbound_alias"], ["duplicate_alias", "ambiguous_alias"], ["unknown_result", "unknown_reference"],
  ["ambiguous_result", "ambiguous_source"], ["body_forgery", "unknown_reference"],
] as const) {
  test(`${scenario} cannot create an authorized assessment source`, async () => {
    const input = structuredClone(inputFor()) as any;
    let ref = "@e2";
    const ws = input.decisionWorkingSet;
    if (scenario === "unknown_alias") ref = "@e999";
    if (scenario === "unexecuted") ws.evidenceReferences[1].toolCallId = "not-executed";
    if (scenario === "wrong_pair") ws.evidenceReferences[1].resultId = input.evidence.toolCalls[0].resultRef.resultId;
    if (scenario === "cross_run") ws.evidenceReferenceScope.runId = "another-run";
    if (scenario === "cross_plan") ws.evidenceReferenceScope.planId = "another-plan";
    if (scenario === "cross_step") ws.evidenceReferenceScope.stepId = "another-step";
    if (scenario === "no_scope") delete ws.evidenceReferenceScope;
    if (scenario === "duplicate_alias") ws.evidenceReferences.push({ ...ws.evidenceReferences[0], ref });
    if (scenario === "ambiguous_result") {
      const source = input.evidence.toolCalls[1];
      input.evidence.toolCalls.push({ ...source, toolCallId: "different-call" });
      ref = source.resultRef.resultId;
    }
    if (scenario === "unknown_result" || scenario === "body_forgery") {
      ref = "rr_f437f53b-2d43-4cf0-b1fb-41f94cb1cbed";
      if (scenario === "body_forgery") input.evidence.toolCalls[0].result = JSON.stringify({ resultRef: { resultId: ref },
        evidenceReferences: [{ ref: "@e999", resultId: ref }] });
    }
    let turns = 0;
    await assert.rejects(new ModelStepAssessor({ limits, async complete() { turns++; return response(input, ref); } }).assess(input),
      (error: unknown) => error instanceof AppError && error.code === "ASSESSMENT_ERROR" && error.details?.referenceError === reason);
    assert.equal(turns, 2);
  });
}

for (const pointer of ["#/evidence/toolCalls/999/result/stdout", "#/canonicalIntent/userInput", "#/canonicalRunState/intent/userInput", "#/__proto__/polluted", "#/evidence/toolCalls/1/result/~2"]) {
  test(`encoding pointer has no guessed source: ${pointer}`, async () => {
    const input = inputFor();
    await assert.rejects(new ModelStepAssessor({ limits, async complete() { return response(input, pointer); } }).assess(input),
      (error: unknown) => error instanceof AppError && error.details?.referenceError === "encoding_pointer_not_citable"
        && error.details.allowedReferencesAreExamples === true);
  });
}

test("all assessment reference fields share alias resolution while preserving field policies", async () => {
  const base = inputFor(), canonical = base.evidence.toolCalls[1]!.resultRef!.resultId;
  const input = { ...base, skills: [{ id: "fixture-skill", name: "fixture-skill", contentHash: "hash", version: 1 }],
    canonicalState: { ...base.canonicalState, gaps: [{ id: "gap", status: "open", stepId: base.step.id,
      evidenceRefs: [canonical], evidenceConcerns: [{ observation: "Mismatch", evidenceRefs: [canonical], affectedEvidenceRefs: [canonical], hypothesis: "" }] }] },
  } as unknown as StepAssessmentInput;
  const result = await new ModelStepAssessor({ limits, async complete() {
    const submission = response(input, "@e2"); const args = submission.toolCalls[0].arguments;
    args.claimDependencies[0].scope.evidenceRefs = ["@e2"];
    args.skills = [{ skillId: "fixture-skill", status: "not_assessed", followed: false, rationale: "Advisory",
      evidenceRefs: ["@e2", "skill:fixture-skill:hash"] }];
    args.concernResolutions = [{ gapId: "gap", concernIndex: 0, status: "unresolved", rationale: "Still open", evidenceRefs: ["@e2"] }];
    args.failedBoundary = { stepId: input.step.id, missingEvidenceKinds: [], violatedSkillRequirements: [],
      reusableEvidenceRefs: ["@e2"], suggestedRepairShape: "repair_leaf", repairPrerequisite: "existing_evidence",
      evidenceConcerns: [{ observation: "An observed mismatch", evidenceRefs: ["@e2"], affectedEvidenceRefs: ["@e2"], hypothesis: "" }] };
    return submission;
  } }).assess(input);
  const fields = [result.criteria[0]!.evidenceRefs, result.claimDependencies![0]!.evidenceRefs,
    result.claimDependencies![0]!.scope.evidenceRefs, result.skills[0]!.evidenceRefs.slice(0, 1),
    result.concernResolutions![0]!.evidenceRefs, result.failedBoundary!.reusableEvidenceRefs,
    result.failedBoundary!.evidenceConcerns![0]!.evidenceRefs, result.failedBoundary!.evidenceConcerns![0]!.affectedEvidenceRefs];
  fields.forEach(refs => assert.deepEqual(refs, [canonical]));
  assert.equal(result.evidenceReferenceAudit!.resolutions.filter(r => r.submittedReference === "@e2").length, 8);
});

test("concerns cannot use candidate prose, and a Skill source cannot masquerade as factual tool evidence", async () => {
  const input = { ...inputFor(), skills: [{ id: "skill", name: "skill", contentHash: "hash" }] } as any;
  for (const field of ["claim", "concern"]) {
    await assert.rejects(new ModelStepAssessor({ limits, async complete() {
      const submission = response(input, input.evidence.toolCalls[1].toolCallId), args = submission.toolCalls[0].arguments;
      if (field === "claim") args.claimDependencies[0].evidenceRefs = ["skill:skill:hash"];
      else args.failedBoundary = { evidenceConcerns: [{ evidenceRefs: ["candidateOutput"] }] };
      return submission;
    } }).assess(input), (error: unknown) => error instanceof AppError && error.details?.referenceError === "source_kind_not_allowed");
  }
});

test("long exact identities are preserved; whitespace or truncation cannot repair a different identity", async () => {
  const base = inputFor(), long = `call_${"exact-identity".repeat(30)}`;
  const source = { ...base.evidence.toolCalls[1]!, toolCallId: long };
  const input = { ...base, evidence: { ...base.evidence, toolCalls: [source] }, decisionWorkingSet: undefined };
  const result = await new ModelStepAssessor({ limits, async complete() { return response(input, long); } }).assess(input);
  assert.deepEqual(result.claimDependencies![0]!.evidenceRefs, [long]);
  await assert.rejects(new ModelStepAssessor({ limits, async complete() { return response(input, ` ${long} `); } }).assess(input), /unknown evidence reference/);
});

for (const versionId of ["current-version", "old-version", "sha256-as-version"]) {
  test(`artifact version binding remains exact: ${versionId}`, async () => {
    const base = inputFor();
    const input = { ...base, currentDecisionView: { workProducts: { currentObjects: [{ path: "report.html", currentVersionId: "current-version",
      sha256: "sha256-as-version" }], deliveryTargets: [] } } } as unknown as StepAssessmentInput;
    const action = new ModelStepAssessor({ limits, async complete() {
      const result = response(input, "@e2"); result.toolCalls[0].arguments.claimDependencies[0].versions = [{ path: "report.html", versionId }];
      return result;
    } }).assess(input);
    if (versionId === "current-version") assert.equal((await action).approved, false);
    else await assert.rejects(action, /non-current or unknown artifact version/);
  });
}

for (const status of ["failed", "empty", "partial", "missing"]) {
  test(`reference resolution does not rewrite ${status} facts or their completion judgment`, async () => {
    const base = inputFor(), original = { status, rows: [], complete: status === "empty" };
    const input = { ...base, evidence: { ...base.evidence, toolCalls: [{ ...base.evidence.toolCalls[1]!, result: JSON.stringify(original),
      operationStatus: status === "failed" ? "failed" : status === "empty" ? "succeeded" : "unknown" }] }, decisionWorkingSet: undefined } as StepAssessmentInput;
    const result = await new ModelStepAssessor({ limits, async complete() { return response(input, input.evidence.toolCalls[0]!.resultRef!.resultId,
      status === "empty"); } }).assess(input);
    assert.equal(result.approved, status === "empty");
    assert.deepEqual(JSON.parse(input.evidence.toolCalls[0]!.result), original);
  });
}

test("supported claims need evidence while a creative candidate can retain an empty claim map", async () => {
  const input = inputFor();
  for (const supported of [true, false]) {
    const action = new ModelStepAssessor({ limits, async complete() {
      const result = response(input, "candidateOutput", true);
      if (supported) result.toolCalls[0].arguments.claimDependencies[0].evidenceRefs = [];
      else result.toolCalls[0].arguments.claimDependencies = [];
      return result;
    } }).assess(input);
    if (supported) await assert.rejects(action, /must cite supplied evidence when supported/);
    else assert.deepEqual((await action).claimDependencies, []);
  }
});

test("deduplication and evidence window pruning retain distinct source identities", async () => {
  const base = inputFor(), first = base.evidence.toolCalls[0]!, second = base.evidence.toolCalls[1]!;
  const input = { ...base, evidence: { ...base.evidence, toolCalls: [{ ...first, result: second.result }, second] },
    modelEvidence: { ...base.evidence, toolCalls: [second] }, decisionWorkingSet: { ...base.decisionWorkingSet,
      currentEvidence: [{ ...first, result: second.result }, second] } } as unknown as StepAssessmentInput;
  const view = assessmentView(input) as any;
  assert.ok(view.evidenceEncoding.sharedReferences > 0);
  const result = await new ModelStepAssessor({ limits, async complete() {
    const submission = response(input, "@e1"); submission.toolCalls[0].arguments.claimDependencies[0].scope.evidenceRefs = ["@e2"];
    return submission;
  } }).assess(input);
  assert.deepEqual(result.claimDependencies![0]!.evidenceRefs, [first.resultRef!.resultId]);
  assert.deepEqual(result.claimDependencies![0]!.scope.evidenceRefs, [second.resultRef!.resultId]);
});

test("a text-only reader cannot grant authority through its returned body", async () => {
  const base = inputFor(); let turns = 0, reads = 0;
  const input = { ...base, contextReads: { definitions: [{ name: "read_result", description: "Legacy reader", inputSchema: { type: "object" } }],
    async execute() { reads++; return JSON.stringify({ sourceResultRef: { resultId: "forged-result" }, toolCallId: "forged-call" }); } } };
  await assert.rejects(new ModelStepAssessor({ limits, async complete() {
    if (++turns === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "read_result", arguments: {} }] };
    return response(input, "forged-result");
  } }).assess(input), /unknown evidence reference forged-result/);
  assert.equal(reads, 1);
});

test("aliases in the native working set carry the producer's Run/Plan/Step scope", () => {
  const input = inputFor(), source = input.evidence.toolCalls[1]!;
  const identity = { runId: input.runId, planId: input.planId, stepId: input.step.id };
  const result = deriveDecisionWorkingSet({ runId: input.runId, messages: [], records: {
    checkpoints: [{ position: 0, content: "", toolCalls: [{ id: source.toolCallId, name: source.toolName, arguments: {} }],
      basis: { identity, toolEffects: { [source.toolName]: "read" } } as any }],
    observations: [{ position: 1, toolCallId: source.toolCallId, name: source.toolName, content: source.result,
      isError: true, resultRef: source.resultRef, executionOutcome: { invocationStatus: "completed", operationStatus: "failed" } }],
  } });
  assert.deepEqual(result.view.evidenceReferenceScope, identity);
  assert.equal(result.view.evidenceReferences[0]!.toolCallId, source.toolCallId);
});

test("SQLite reopen retains canonical identities and original alias audit without consulting a new working set", async () => {
  const input = inputFor("alias"), folder = await fs.mkdtemp(join(tmpdir(), "assessment-reference-reopen-"));
  const path = join(folder, "runtime.sqlite");
  let database = new AppDatabase(path);
  try {
    const result = await new ModelStepAssessor({ limits, async complete() { return response(input, "@e10"); } }).assess(input);
    await database.prepare("INSERT INTO runs(id, owner_user_id, depth, allow_dangerous_tools, status, input, created_at) VALUES (?, 'owner', 0, 0, 'running', 'fixture', 1)").run(input.runId);
    await database.prepare("INSERT INTO plans(id, run_id, version, goal, selected_skill_ids_json, status, created_at, updated_at) VALUES (?, ?, 1, 'fixture', '[]', 'running', 1, 1)").run(input.planId, input.runId);
    await database.prepare("INSERT INTO plan_steps(plan_id, step_id, position, objective, dependencies_json, skill_ids_json, recommended_tool_names_json, success_criteria_json, status) VALUES (?, ?, 0, 'fixture', '[]', '[]', '[]', '[]', 'running')").run(input.planId, input.step.id);
    await new PlanRepository(database).saveAssessment(result);
    await database.close(); database = new AppDatabase(path);
    const restored = (await new PlanRepository(database).assessments(input.planId))[0]!;
    assert.deepEqual(restored.evidenceReferenceAudit, result.evidenceReferenceAudit);
    assert.deepEqual(restored.claimDependencies, result.claimDependencies);
    assert.deepEqual(restored.concernResolutions, result.concernResolutions);
    const changed = structuredClone(input) as any;
    changed.decisionWorkingSet.evidenceReferences[9] = { ...changed.decisionWorkingSet.evidenceReferences[0], ref: "@e10" };
    assessmentView(changed);
    assert.deepEqual((await new PlanRepository(database).assessments(input.planId))[0]!.evidenceReferenceAudit, result.evidenceReferenceAudit);
    await database.prepare("UPDATE skill_compliance_assessments SET inspection_json = NULL WHERE id = ?").run(result.id);
    assert.equal((await new PlanRepository(database).assessments(input.planId))[0]!.evidenceReferenceAudit, undefined);
    await database.prepare("UPDATE skill_compliance_assessments SET claim_dependencies_json = ? WHERE id = ?")
      .run(JSON.stringify([{ ...result.claimDependencies![0], evidenceRefs: ["@e10"] }]), result.id);
    await assert.rejects(new PlanRepository(database).assessments(input.planId), (error: unknown) => error instanceof AppError
      && error.details?.referenceError === "legacy_unbound_reference");
  } finally { await database.close(); await fs.rm(folder, { recursive: true, force: true }); }
});

for (const view of ["result", "producer_exchange", "step_history_then_exchange"] as const) {
  test(`native RunService assessment reads keep formal producer provenance: ${view}`, async () => {
    const database = new AppDatabase(":memory:");
    let businessCalls = 0, executionTurns = 0, assessmentTurns = 0, sourceId = "";
    try {
      const runs = new RunService({ assessmentMode: "model", database, skills: new SkillService(database),
        tools: [{ name: "fixture_read", description: "Read a neutral local fixture", inputSchema: { type: "object" },
          executionMode: "parallel", replaySafe: true, parse: value => value,
          execute: async () => { businessCalls++; return { detail: "The observed value is 42." }; } }],
        plannerFactory: () => ({ async plan(task) {
          const proposal = await singleStepTestPlanner().plan(task);
          return { ...proposal, steps: proposal.steps.map(step => ({ ...step,
            successCriteria: step.successCriteria.map(c => ({ ...c, verification: "model_judged" as const })) })) };
        } }),
        modelFactory: () => ({ limits, async complete(invocation) {
          if (invocation.phase !== "assessment") {
            if (++executionTurns === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fixture-source", name: "fixture_read", arguments: {} }] };
            const tool = invocation.messages.findLast(message => message.role === "tool" && message.name === "fixture_read");
            sourceId = JSON.parse(tool!.content).resultRef.resultId;
            return { content: "The observed value is 42.", finishReason: "stop", toolCalls: [] };
          }
          const projected = context(invocation), contract = projected.evidenceReferenceContract;
          assessmentTurns++;
          if (assessmentTurns === 1 || view === "step_history_then_exchange" && assessmentTurns === 2) {
            if (view === "step_history_then_exchange" && assessmentTurns === 2) assert.deepEqual(contract.readSources, []);
            const readView = view === "step_history_then_exchange" ? assessmentTurns === 1 ? "step_history" : "producer_exchange" : view;
            assert.ok(invocation.tools.some(tool => tool.name === "read_result"));
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `assessment-read-${assessmentTurns}`, name: "read_result",
              arguments: { resultId: sourceId, view: readView,
                ...(readView === "result" ? { pointer: "/detail" } : readView === "producer_exchange" ? { toolCallId: "fixture-source" } : {}) } }] };
          }
          assert.equal(contract.readSources[0].resultId, sourceId);
          assert.equal(contract.readSources[0].toolCallId, "fixture-source");
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "assessment-submit", name: "submit_assessment", arguments: {
            criteria: projected.step.successCriteria.map((c: any) => ({ criterionId: c.id, satisfied: true, rationale: "The answer gives the observed fixture value.",
              evidenceRefs: [sourceId], contractCheck: { status: "valid", rationale: "Requested value." } })), skills: [],
            claimDependencies: [{ claimId: "value", claim: "The observed value is 42.", material: true, status: "supported", evidenceRefs: [sourceId],
              scope: { description: "Requested fixture", evidenceRefs: ["canonicalIntent"] }, versions: [] }],
            concernResolutions: [], feedback: "", failedBoundary: null,
          } }] };
        } }),
      });
      const run = await runs.execute("owner", "Read the fixture and tell me the observed value.");
      assert.equal(run.status, "completed");
      assert.equal(businessCalls, 1);
      const events = await runs.events("owner", run.id);
      assert.equal(events.filter(e => e.type === "context.history.read" && e.data.phase === "assessment").length, view === "step_history_then_exchange" ? 2 : 1);
      const row = await database.prepare("SELECT inspection_json FROM skill_compliance_assessments WHERE plan_id IN (SELECT id FROM plans WHERE run_id = ?)")
        .get<{ inspection_json: string }>(run.id);
      const audit = JSON.parse(row!.inspection_json).evidenceReferenceAudit;
      const claim = audit.resolutions.find((r: any) => r.field === "claimDependencies[0].evidenceRefs[0]");
      assert.equal(claim.toolCallId, "fixture-source");
      assert.equal(claim.resultId, sourceId);
      assert.equal(claim.producer.runId, run.id);
      assert.equal(claim.read.view, view === "result" ? "result" : "producer_exchange");
      assert.equal(events.some(e => e.type === "assessment.validation.rejected"), false);
    } finally { await database.close(); }
  });
}

test("conflicting call/Result pairs invalidate both canonical IDs and aliases", async () => {
  const base = inputFor(), call = base.evidence.toolCalls[1]!;
  const wrong = { schema: "agentloop.resultRef/v1" as const, resultId: "rr_924c1133-6b2d-48c3-a1f1-9f0c05c0f223" };
  const input = { ...base, evidence: { ...base.evidence, toolCalls: [...base.evidence.toolCalls, { ...call, resultRef: wrong }] } };
  for (const ref of [call.toolCallId, call.resultRef!.resultId, wrong.resultId, "@e2"]) {
    await assert.rejects(new ModelStepAssessor({ limits, async complete() { return response(input, ref); } }).assess(input),
      (error: unknown) => error instanceof AppError && error.details?.referenceError === "ambiguous_source");
  }
});

test("foreign working-set sources and inherited concern names cannot establish new supported facts", async () => {
  const base = inputFor(), source = base.evidence.toolCalls[1]!;
  const foreign = { ...base, evidence: { ...base.evidence, toolCalls: [] }, decisionWorkingSet: { ...base.decisionWorkingSet,
    evidenceReferenceScope: { runId: "other-run", planId: base.planId, stepId: base.step.id }, currentEvidence: [source] } } as unknown as StepAssessmentInput;
  await assert.rejects(new ModelStepAssessor({ limits, async complete() { return response(foreign, source.resultRef!.resultId); } }).assess(foreign), /unknown evidence reference/);
  const inherited = { ...base, canonicalState: { ...base.canonicalState, gaps: [{ id: "prior-gap", status: "open", stepId: base.step.id,
    evidenceRefs: ["prior-concern-reference"] }] } } as unknown as StepAssessmentInput;
  await assert.rejects(new ModelStepAssessor({ limits, async complete() {
    const submission = response(inherited, "candidateOutput"); submission.toolCalls[0].arguments.claimDependencies[0].evidenceRefs = ["prior-concern-reference"];
    return submission;
  } }).assess(inherited), (error: unknown) => error instanceof AppError && error.details?.referenceError === "source_kind_not_allowed");
});

test("injected assessors cannot bypass exact reference validation with non-string values", async () => {
  const input = inputFor();
  const result = await new ModelStepAssessor({ limits, async complete() { return response(input, "@e2"); } }).assess(input);
  assert.throws(() => enforceAdmittedAssessment(input, { ...result, criteria: [{ ...result.criteria[0]!, evidenceRefs: [123] }] } as any),
    (error: unknown) => error instanceof AppError && error.details?.referenceError === "invalid_reference");
});

test("reference directory stays bounded and omitted read bindings remain deterministically citable", async () => {
  const base = inputFor(), sources = Array.from({ length: 100 }, (_, i) => ({ resultId: `authorized-result-${i}`,
    producer: { runId: base.runId, planId: base.planId, stepId: base.step.id }, read: { resultId: `authorized-result-${i}`, view: "result" } }));
  const input = { ...base, contextReads: { definitions: [], sources, execute: async () => { throw new Error("No reread needed"); } } };
  const contract = (assessmentView(input) as any).evidenceReferenceContract;
  assert.equal(contract.readSources.length, 8);
  assert.equal(contract.readSourceCount, 100);
  assert.equal(contract.readSourcesComplete, false);
  assert.ok(JSON.stringify(contract).length < 12_000);
  const result = await new ModelStepAssessor({ limits, async complete() { return response(input, sources[0]!.resultId); } }).assess(input);
  assert.deepEqual(result.claimDependencies![0]!.evidenceRefs, [sources[0]!.resultId]);
});

test("repeated authorized read windows retain all selectors in the canonical audit", async () => {
  const base = inputFor(), resultId = base.evidence.toolCalls[1]!.resultRef!.resultId;
  const sources = ["/stdout", "/stderr"].map(pointer => ({ resultId, toolCallId: base.evidence.toolCalls[1]!.toolCallId,
    producer: { runId: base.runId, planId: base.planId, stepId: base.step.id }, read: { resultId, view: "result", pointer } }));
  const input = { ...base, contextReads: { definitions: [], sources, execute: async () => "" } };
  const result = await new ModelStepAssessor({ limits, async complete() { return response(input, resultId); } }).assess(input);
  assert.deepEqual(result.evidenceReferenceAudit!.resolutions[0]!.reads!.map(read => read.pointer), ["/stdout", "/stderr"]);
});

test("an acknowledged assessment read is rehydrated from its durable Action without another read or business execution", async () => {
  const database = new AppDatabase(":memory:");
  let businessCalls = 0, turns = 0, sourceId = "", restored = false;
  try {
    const runs = new RunService({ assessmentMode: "model", database, skills: new SkillService(database),
      tools: [{ name: "fixture_read", description: "Read a neutral fixture", inputSchema: { type: "object" }, executionMode: "parallel",
        replaySafe: true, parse: value => value, execute: async () => { businessCalls++; return { detail: "42" }; } }],
      plannerFactory: () => ({ async plan(task) {
        const proposal = await singleStepTestPlanner().plan(task);
        return { ...proposal, steps: proposal.steps.map(step => ({ ...step,
          successCriteria: step.successCriteria.map(c => ({ ...c, verification: "model_judged" as const })) })) };
      } }),
      modelFactory: () => ({ limits, async complete(invocation) {
        if (invocation.phase === "assessment") {
          const view = context(invocation);
          assert.equal(view.evidenceReferenceContract.readSources[0].resultId, sourceId);
          restored = true;
          return response({ step: view.step } as StepAssessmentInput, sourceId, true);
        }
        if (++turns === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "source", name: "fixture_read", arguments: {} }] };
        const message = invocation.messages.findLast(m => m.role === "tool" && m.name === "fixture_read")!;
        sourceId = JSON.parse(message.content).resultRef.resultId;
        const frame = JSON.parse(invocation.runtimeContext!.content.split('<loop_step_frame source="server">\n')[1]!.split("\n</loop_step_frame>")[0]!);
        const identity = frame.currentDecisionView.identity;
        const reader = createResultTool(new RuntimeResultRepository(database));
        const args = { resultId: sourceId, pointer: "/detail" };
        const grant = createCapabilityGrant({ actorUserId: "owner", runId: identity.runId, planId: identity.planId, stepId: identity.stepId,
          allowedToolNames: ["read_result"], allowedSkillIds: [], depth: 0 });
        // Simulate the acknowledged read left by an interrupted earlier
        // assessor. It uses the actual repository reader and Action ledger.
        await new RuntimeActionRepository(database).execute({ runId: identity.runId, planId: identity.planId, stepId: identity.stepId,
          kind: "tool_call", replayPolicy: "safe", deadlineMs: 1000,
          metadata: { phase: "assessment", toolName: "read_result", toolCallId: "prior-assessment-read", arguments: args } },
        () => reader.execute({ grant }, reader.parse(args)));
        return { content: "The observed value is 42.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.execute("owner", "Read the fixture and state its observed value.");
    assert.equal(run.status, "completed"); assert.equal(restored, true); assert.equal(businessCalls, 1);
    const reads = (await new RuntimeActionRepository(database).list(run.id)).filter(action => action.metadata.phase === "assessment" && action.metadata.toolName === "read_result");
    assert.equal(reads.length, 1);
    assert.equal(reads[0]!.state, "succeeded");
  } finally { await database.close(); }
});
