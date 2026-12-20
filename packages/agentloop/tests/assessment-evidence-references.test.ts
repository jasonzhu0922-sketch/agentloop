import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import type { StepAssessmentInput } from "../src/planning/contracts.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { AppError } from "../src/shared/errors.ts";
import { AssessmentEvidenceReferences } from "../src/planning/assessment-evidence-references.ts";
import { deriveDecisionWorkingSet } from "../src/runtime/decision-working-set.ts";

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

// This exercises Runtime-owned reference normalization, not the retired
// model-facing QA/evidenceRefs protocol. Judgment authority stays elsewhere.
function normalize(input: StepAssessmentInput, ref: unknown) {
  const registry = new AssessmentEvidenceReferences(input);
  const value = registry.normalizeSubmission({ criteria: [{ satisfied: false, evidenceRefs: [ref] }] }) as any;
  return { value, audit: registry.audit() };
}
for (const type of ["call", "result", "alias"] as const) {
  test(`Runtime resolves authorized ${type} identities without changing the result judgment`, () => {
    const input = inputFor("alias"), source = input.evidence.toolCalls[9]!;
    const ref = type === "call" ? source.toolCallId : type === "result" ? source.resultRef!.resultId : "@e10";
    const before = structuredClone(input);
    const { value, audit } = normalize(input, ref);
    assert.equal(value.criteria[0].satisfied, false);
    assert.deepEqual(value.criteria[0].evidenceRefs, [type === "call" ? source.toolCallId : source.resultRef!.resultId]);
    assert.equal(audit.resolutions[0]!.submittedReference, ref);
    assert.equal(audit.resolutions[0]!.toolCallId, source.toolCallId);
    assert.deepEqual(input, before);
  });
}
for (const [scenario, reason] of [
  ["unknown_alias", "unknown_alias"], ["unexecuted", "unbound_alias"], ["wrong_pair", "call_result_mismatch"],
  ["cross_run", "out_of_scope_alias"], ["cross_plan", "out_of_scope_alias"], ["cross_step", "out_of_scope_alias"],
  ["no_scope", "unbound_alias"], ["duplicate_alias", "ambiguous_alias"], ["unknown_result", "unknown_reference"],
  ["ambiguous_result", "ambiguous_source"], ["body_forgery", "unknown_reference"],
] as const) {
  test(`Runtime rejects ${scenario} instead of manufacturing source authority`, () => {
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

    assert.throws(() => normalize(input, ref),
      (error: unknown) => error instanceof AppError && error.details?.referenceError === reason);
  });
}
for (const pointer of ["#/evidence/toolCalls/999/result/stdout", "#/canonicalIntent/userInput",
  "#/canonicalRunState/intent/userInput", "#/__proto__/polluted", "#/evidence/toolCalls/1/result/~2"]) {
  test(`encoding pointer is not a persistent source identity: ${pointer}`, () => {
    assert.throws(() => normalize(inputFor(), pointer),
      (error: unknown) => error instanceof AppError && error.details?.referenceError === "encoding_pointer_not_citable");
  });
}
test("long exact identities survive normalization; whitespace and truncation do not select the same source", () => {
  const base = inputFor(), long = `call_${"exact-identity".repeat(30)}`;
  const input = { ...base, evidence: { ...base.evidence, toolCalls: [{ ...base.evidence.toolCalls[1]!, toolCallId: long }] }, decisionWorkingSet: undefined };
  assert.deepEqual(normalize(input, long).value.criteria[0].evidenceRefs, [long]);
  for (const invalid of [` ${long} `, long.slice(0, -1), 123, null]) {
    assert.throws(() => normalize(input, invalid), (error: unknown) => error instanceof AppError);
  }
});
for (const status of ["failed", "empty", "partial", "missing"]) {
  test(`Runtime normalization preserves ${status} payloads and judgments`, () => {
    const base = inputFor(), original = { status, rows: [], complete: status === "empty" };
    const source = { ...base.evidence.toolCalls[1]!, result: JSON.stringify(original) };
    const input = { ...base, evidence: { ...base.evidence, toolCalls: [source] }, decisionWorkingSet: undefined };
    assert.equal(normalize(input, source.resultRef!.resultId).value.criteria[0].satisfied, false);
    assert.deepEqual(JSON.parse(input.evidence.toolCalls[0]!.result), original);
  });
}
test("identical bytes retain distinct source identities", () => {
  const base = inputFor(), [first, second] = base.evidence.toolCalls;
  const input = { ...base, evidence: { ...base.evidence, toolCalls: [{ ...first!, result: second!.result }, second!] } };
  assert.deepEqual(normalize(input, "@e1").value.criteria[0].evidenceRefs, [first!.resultRef!.resultId]);
  assert.deepEqual(normalize(input, "@e2").value.criteria[0].evidenceRefs, [second!.resultRef!.resultId]);
});
test("conflicting call/Result pairs invalidate both persistent identities and aliases", () => {
  const base = inputFor(), source = base.evidence.toolCalls[1]!;
  const wrong = { schema: "agentloop.resultRef/v1" as const, resultId: "rr_924c1133-6b2d-48c3-a1f1-9f0c05c0f223" };
  const input = { ...base, evidence: { ...base.evidence, toolCalls: [...base.evidence.toolCalls, { ...source, resultRef: wrong }] } };
  for (const ref of [source.toolCallId, source.resultRef!.resultId, wrong.resultId, "@e2"]) {
    assert.throws(() => normalize(input, ref),
      (error: unknown) => error instanceof AppError && error.details?.referenceError === "ambiguous_source");
  }
});
test("foreign working-set evidence and historical concern names do not grant factual authority", () => {
  const base = inputFor(), source = base.evidence.toolCalls[1]!;
  const input = { ...base, evidence: { ...base.evidence, toolCalls: [] }, decisionWorkingSet: {
    ...base.decisionWorkingSet, evidenceReferenceScope: { runId: "other", planId: base.planId, stepId: base.step.id },
    currentEvidence: [source] } } as StepAssessmentInput;
  assert.throws(() => normalize(input, source.resultRef!.resultId), /unknown evidence reference/);
  const inherited = { ...base, canonicalState: { ...base.canonicalState, gaps: [{ id: "prior-gap", status: "open", stepId: base.step.id,
    evidenceRefs: ["prior-concern-reference"] }] } } as StepAssessmentInput;
  assert.throws(() => normalize(inherited, "prior-concern-reference"),
    (error: unknown) => error instanceof AppError && error.details?.referenceError === "source_kind_not_allowed");
});
test("read-source directory examples are bounded without discarding authorized bindings", () => {
  const base = inputFor(), sources = Array.from({ length: 100 }, (_, i) => ({ resultId: `authorized-result-${i}`,
    producer: { runId: base.runId, planId: base.planId, stepId: base.step.id }, read: { resultId: `authorized-result-${i}`, view: "result" } }));
  const input = { ...base, contextReads: { definitions: [], sources, execute: async () => { throw Error("must not reread"); } } };
  const contract = new AssessmentEvidenceReferences(input).contract();
  assert.equal(contract.readSources.length, 8); assert.equal(contract.readSourceCount, 100);
  assert.equal(contract.readSourcesComplete, false);
  assert.deepEqual(normalize(input, sources[0]!.resultId).value.criteria[0].evidenceRefs, [sources[0]!.resultId]);
});
test("Runtime retains exact selectors from repeated authorized read windows", () => {
  const base = inputFor(), source = base.evidence.toolCalls[1]!, resultId = source.resultRef!.resultId;
  const sources = ["/stdout", "/stderr"].map(pointer => ({ resultId, toolCallId: source.toolCallId,
    producer: { runId: base.runId, planId: base.planId, stepId: base.step.id }, read: { resultId, view: "result", pointer } }));
  const input = { ...base, contextReads: { definitions: [], sources, execute: async () => "" } };
  assert.deepEqual(normalize(input, resultId).audit.resolutions[0]!.reads!.map(read => read.pointer), ["/stdout", "/stderr"]);
});
test("reconstructed Runtime audit rebinds sources and rejects a mismatched scope", () => {
  const input = inputFor(), { value, audit } = normalize(input, "@e2");
  const registry = new AssessmentEvidenceReferences(input);
  registry.normalizeSubmission(value);
  assert.equal(registry.audit(audit).resolutions[0]!.submittedReference, "@e2");
  assert.notEqual(registry.audit({ ...audit, runId: "foreign" }).resolutions[0]!.submittedReference, "@e2");
});
