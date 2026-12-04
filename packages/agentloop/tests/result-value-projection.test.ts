import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { projectResultValue } from "../src/runtime/result-value-projection.ts";
import { projectEvidenceDecisionForPrompt } from "../src/runtime/evidence-decision-projection.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { projectCommandResult } from "../src/runtime/command-result-projection.ts";

const resultRef = { schema: "agentloop.resultRef/v1" as const, resultId: "rr_11111111-1111-4111-8111-111111111111" };
test("arbitrary producer values retain exact readable identity independently of Skill schema declarations", () => {
  for (const value of [{ rows: Array.from({ length: 5000 }, (_, i) => ({ i, value: "原始数据".repeat(20) })) },
    { schema: "future.unknown/v99", payload: "x".repeat(400000) }, Array(40000).fill(false), "text".repeat(100000), { ["huge-key".repeat(40000)]: 1 }]) {
    const original = JSON.stringify(value);
    const shown: any = projectResultValue(value, { pointer: "/any/value", resultRef });
    assert.equal(shown.complete, false);
    assert.deepEqual(shown.contentReference.resultRef, resultRef);
    assert.equal(shown.contentReference.pointer, "/any/value");
    assert.equal(shown.originalSha256, createHash("sha256").update(original).digest("hex"));
    assert.ok(JSON.stringify(shown).length < 12000);
    assert.equal(JSON.stringify(value), original);
  }
  for (const value of [null, false, 0, { exact: "small evidence" }, []]) assert.deepEqual(projectResultValue(value, { pointer: "" }), value);
});

test("missing Skill computation declarations cannot exhaust fixed context through diagnostics", async () => {
  const observation = { undeclaredProducerShape: true, facts: { rows: "unverified source data ".repeat(40000) } };
  const decision: any = { assessmentBlockers: [], diagnostics: [{ toolCallId: "compute", resultRef,
    kind: "missing_inputs", error: "missing computationInputs", authentication: "unverified", applicability: "unknown", outputs: [], observation }] };
  const snapshot = JSON.stringify(decision);
  const options = { runId: "regression", systemPrompt: "system", runtimeContext: { id: "context", phase: "execution" as const, content: "Exact user goal and runtime authority" },
    model: { limits: { contextWindowTokens: 128000, maxOutputTokens: 16384 }, complete: async () => { throw Error("No summarizer or provider call is needed"); } } };
  const before = new ContextAssembler(options);
  before.setRuntimeStepFrame(JSON.stringify({ evidenceDecision: decision }));
  await assert.rejects(before.assemble([{ role: "user", content: "continue" }], []), /leave no message budget/);
  const projected = projectEvidenceDecisionForPrompt(decision);
  const after = new ContextAssembler(options);
  after.setRuntimeStepFrame(JSON.stringify({ evidenceDecision: projected }));
  const assembly = await after.assemble([{ role: "user", content: "continue" }], []);
  assert.ok(assembly.estimatedInputTokens < 10000);
  assert.equal(projected.diagnostics[0].authentication, "unverified");
  assert.equal(projected.diagnostics[0].error, "missing computationInputs");
  assert.equal(JSON.stringify(decision), snapshot);
});

test("unknown oversized receipt fields obey the shared value transport bound", () => {
  const source = { exitCode: 0, stdout: "{}", stderr: "", resultRef,
    evidenceReceipt: { schema: "future.receipt/v99", facts: { value: 1 }, evidenceKinds: "x".repeat(600000) } };
  const projected: any = projectCommandResult(source);
  assert.ok(JSON.stringify(projected).length < 20000);
  assert.equal(projected.evidenceReceipt.contentReference.pointer, "/evidenceReceipt");
  assert.equal(projected.evidenceReceipt.complete, false);
  assert.equal(source.evidenceReceipt.evidenceKinds.length, 600000);
});
