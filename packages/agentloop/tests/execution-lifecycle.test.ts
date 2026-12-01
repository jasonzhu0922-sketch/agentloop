import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService, repairLeafForFailedBoundary } from "../src/runtime/run-service.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { deriveRuntimeStepEvidenceState, runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";
import { createRuntimeResult } from "../src/runtime/runtime-result.ts";
import { selectRecoveryResultInputs } from "../src/runtime/recovery-result-selection.ts";
import { freezeStepReview } from "../src/runtime/step-lifecycle.ts";
import { AssessmentEvidenceReferences } from "../src/planning/assessment-evidence-references.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const source = { id: "src_11111111111111111111111111111111", originalName: "facts.txt", mimeType: "text/plain",
  extension: ".txt", byteSize: 9, sha256: hash("original"), status: "ready" as const, chunkCount: 1, truncated: false };
const uploadResult = (id = source.id, version = source.sha256, content = "observed facts") => JSON.stringify({
  schema: "agentloop.uploadedSourceRead/v1", sourceId: id, sourceSha256: version, returnedChunks: 1,
  chunks: [{ chunkIndex: 0, content, sha256: hash(content) }], evidenceReceipt: {
    schema: "agentloop.toolEvidenceReceipt/v1", sourceType: "uploaded_source",
    sourceRefs: [{ sourceId: id, chunkIndex: 0, sha256: hash(content) }],
    evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] },
  },
});

test("neutral upload evidence survives a changed method, while identity/version and explicit workflow remain authoritative", () => {
  const policy = runtimeStepToolProgressPolicy(["source_summary"], { uploadedSources: [source], requiredUploadedSourceIds: [source.id],
    evidenceProducers: [{ evidenceKind: "source_summary", capabilityId: "workspace_file_read", resolvedToolNames: ["computer_read_file"] }] });
  const state = (result = uploadResult(), toolName = "read_source", p = policy) => deriveRuntimeStepEvidenceState({ policy: p,
    evidence: [{ toolName, toolCallId: "read", result, isError: false }] })!;
  assert.deepEqual(state().missingToolEvidenceKinds, []);
  assert.deepEqual(state(uploadResult("another-source")).missingToolEvidenceKinds, ["source_summary"]);
  assert.deepEqual(state(uploadResult(source.id, hash("obsolete"))).missingToolEvidenceKinds, ["source_summary"]);
  assert.deepEqual(state(uploadResult(), "host_fake").missingToolEvidenceKinds, ["source_summary"]);
  assert.deepEqual(state(uploadResult().replace("observed facts", "forged facts")).missingToolEvidenceKinds, ["source_summary"]);
  assert.deepEqual(state(uploadResult(), "read_source", { ...policy, requiredUploadedSourceIds: [source.id, "second-source"] }).missingToolEvidenceKinds, ["source_summary"]);
  assert.deepEqual(state().sourceEvidence?.[0]?.evidenceToolCallIds, ["read"]);
  assert.equal(state(uploadResult(source.id, hash("obsolete"))).sourceEvidence?.[0]?.status, "version_mismatch");
  assert.deepEqual(state(uploadResult(), "read_source", { ...policy, evidenceProducers: [{ evidenceKind: "source_summary",
    capabilityId: "required_workflow", skillId: "required-skill", resolvedToolNames: ["computer_run_command"] }] }).missingToolEvidenceKinds, ["source_summary"]);
});

test("recovery selects committed source observations only for required uploads, retaining original producer identity", () => {
  const record = createRuntimeResult({ kind: "tool", producer: { runId: "run", planId: "plan", stepId: "failed",
    toolCallId: "original-read", toolName: "read_source" }, value: JSON.parse(uploadResult()), publication: { status: "committed" } });
  assert.deepEqual(selectRecoveryResultInputs([record], new Set(["report"])), []);
  const selected = selectRecoveryResultInputs([record], new Set(["report"]), [source.id]);
  assert.deepEqual(selected, [record]);
  assert.equal(selected[0]!.producer.stepId, "failed");
});

test("an unrelated bound Result cannot substitute for a required upload's acquisition route at Admission", () => {
  const canonicalState = createCanonicalRunState({ runId: "source-route", userInput: "Read the uploaded facts",
    understanding: understandTask({ objective: "Read the uploaded facts" }) });
  const ref = { schema: "agentloop.resultRef/v1" as const, resultId: "rr_00000000-0000-4000-8000-000000000001" };
  assert.throws(() => admitPlan({ runId: canonicalState.runId, canonicalState, availableSkills: [],
    availableToolNames: new Set(["computer_read_file"]), availableUploadedSourceIds: [source.id], availableResultRefs: [ref],
    proposal: { goal: "Read the uploaded facts", selectedSkillIds: [], steps: [{ id: "facts", objective: "Read facts",
      dependencies: [], skillIds: [], requiredCapabilities: ["workspace_file_read"], inputResultRefs: [ref],
      sourceConstraint: { requiredUploadedSourceIds: [source.id] },
      successCriteria: [{ id: "facts", description: "Read facts", source: "task" }] }] },
  }), /requires uploaded sources without an authorized upload reader/);
});

for (const outcome of ["approve", "reject", "mutate", "unavailable"] as const) test(`Run reviews current files when model never returns a candidate; outcome=${outcome}`, async t => {
  const approve = outcome === "approve";
  const root = await mkdtemp(join(tmpdir(), "lifecycle-review-"));
  const db = new AppDatabase(join(root, "runtime.sqlite"));
  let closed = false;
  t.after(async () => { if (!closed) await db.close(); await rm(root, { recursive: true, force: true }); });
  let turns = 0, reviews = 0, recoveries = 0;
  const goal = "Create an HTML report preserving the supplied amount 42.";
  const runs = new RunService({ database: db, skills: new SkillService(db), workspaceRoot: root, maxSteps: 12,
    plannerFactory: () => ({ plan: async () => ({ goal, selectedSkillIds: [], steps: [{ id: "report", objective: goal,
      dependencies: [], skillIds: [], requiredCapabilities: ["workspace_artifact_write", "artifact_acceptance"],
      targetIds: ["report"], successCriteria: [{ id: "content", description: goal, source: "task", verification: "model_judged" }] }] }) }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
        mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal, evidenceStrategy: "none",
        sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
          deliverables: [{ targetId: "report", purpose: goal, expectedArtifactCount: 1, action: "create", kind: "html", format: "html", surface: "workspace_artifact" }] },
      } }] };
      if ((request.runtimeContext?.content ?? "").includes("<runtime_failure_report>")) return { content: "The requested content could not be accepted.", finishReason: "stop", toolCalls: [] };
      turns++;
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `call-${turns}`,
        name: turns === 1 ? "computer_write_file" : "verify_artifact_acceptance",
        arguments: turns === 1 ? { path: "report.html", deliveryTargetId: "report", content: "<!doctype html><html><body><p>Amount 42</p></body></html>" }
          : { artifactPath: "report.html" } }] };
    } }),
    assessorFactory: () => ({ assess: async input => {
      reviews++;
      assert.equal(input.reviewSnapshot?.purpose, "delivery_review");
      assert.match(input.reviewContents?.[0]?.content ?? "", /Amount 42/);
      assert.ok(new AssessmentEvidenceReferences(input).contract().contextReferences.includes("reviewContents"));
      const base = await approvingTestAssessor().assess(input);
      if (outcome === "mutate") {
        const artifacts = await runs.processArtifacts("owner", input.runId);
        const started = (await runs.events("owner", input.runId)).find(event => event.type === "run.started")!;
        await writeFile(join(String(started.data.workspaceRoot), artifacts[0]!.path), "changed after review");
        return base;
      }
      return outcome !== "reject" ? base : { ...base, approved: false, feedback: "The report omits required explanation.",
        criteria: base.criteria.map(c => c.criterionId === "content" ? { ...c, satisfied: false } : c) };
    } }),
    recoveryPlannerFactory: () => ({ decide: async input => { recoveries++; return {
      actionId: input.action.id, expectedActionRevision: input.action.revision, decision: "fail", rationale: "No changed strategy is available.", evidenceRefs: [],
    }; } }),
  });
  if (outcome === "unavailable") {
    const original = runs.readProcessArtifact.bind(runs);
    runs.readProcessArtifact = async (...args) => {
      const read = await original(...args);
      // A syntactically valid but empty observed body must not be promoted
      // merely because an injected assessor returns true.
      return { ...read, content: Buffer.alloc(0) };
    };
  }
  let run;
  try { run = await runs.executeConversation("owner", goal, { allowDangerousTools: true }); }
  catch (error) {
    assert.ok(["mutate", "unavailable"].includes(outcome));
    run = (await runs.list("owner"))[0]!;
  }
  const events = await runs.events("owner", run.id);
  assert.equal(run.status, approve ? "completed" : "failed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
  assert.equal(reviews, outcome === "unavailable" ? 0 : 1);
  if (outcome === "approve" || outcome === "reject") assert.equal(recoveries, approve ? 0 : 1);
  assert.ok(turns <= 5);
  assert.equal(events.filter(e => e.type === "runtime.review_snapshot.created").length, 1);
  assert.equal(events.filter(e => e.type === "terminal.delivery_committed").length, approve ? 1 : 0);
  if (approve) {
    await runs.whenRunIdle(run.id);
    await db.close();
    closed = true;
    const reopened = new AppDatabase(join(root, "runtime.sqlite"));
    try {
      const repository = new PlanRepository(reopened);
      const persisted = await repository.getByRun(run.id);
      assert.equal(persisted.steps[0]!.status, "completed");
      const assessment = (await repository.assessments(persisted.id)).at(-1)!;
      assert.equal(assessment.reviewBinding!.snapshot.id, persisted.steps[0]!.evidence!.reviewSnapshot!.id);
      assert.equal((await new CanonicalRunStateRepository(reopened).get(run.id)).terminal?.status, "completed");
    } finally { await reopened.close(); }
  }
});

test("file references cannot replace an unfinished conversational answer in a composite delivery", () => {
  const view = { candidateReadiness: { readyForAssessment: true, blockedBy: [] },
    identity: { runId: "r", stepId: "s", decisionBasisDigest: "facts" },
    workProducts: { deliveryTargets: [{ targetId: "file", path: "report.html", versionId: "v", sha256: "a" }] },
    currentGap: { receipts: { missingToolEvidenceKinds: [] } } } as any;
  assert.equal(freezeStepReview(view, "stalled", undefined, true).purpose, "execution_diagnostic");
  const first = freezeStepReview(view, "stalled");
  const next = freezeStepReview({ ...view, identity: { ...view.identity, eventWatermark: 999, viewId: "audit-only" } }, "stalled");
  assert.equal(first.id, next.id, "audit-only revision does not invent a new review identity");
});

test("an execution stall creates a diagnostic Gap without manufacturing an Assessment", async t => {
  const root = await mkdtemp(join(tmpdir(), "lifecycle-diagnostic-"));
  const db = new AppDatabase(":memory:");
  t.after(async () => { await db.close(); await rm(root, { recursive: true, force: true }); });
  let calls = 0, assessments = 0, recoveries = 0;
  const runs = new RunService({ database: db, skills: new SkillService(db), workspaceRoot: root, maxSteps: 2,
    tools: [{ name: "observe", effect: "read", description: "Observe current state", executionMode: "parallel", replaySafe: true,
      inputSchema: { type: "object" }, parse: v => v, execute: async () => ({ value: 42 }) }],
    plannerFactory: () => ({ plan: async task => ({ goal: task.canonicalState.intent.userInput, selectedSkillIds: [], steps: [{
      id: "answer", objective: "Answer with the observed number", dependencies: [], skillIds: [], requiredCapabilities: ["authorized_tool_use"],
      successCriteria: [{ id: "answer", source: "task", description: "Present the number" }] }] }) }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if ((request.runtimeContext?.content ?? "").includes("<runtime_failure_report>")) return { content: "No answer was completed.", finishReason: "stop", toolCalls: [] };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `read-${++calls}`, name: "observe", arguments: {} }] };
    } }),
    assessorFactory: () => ({ assess: async input => { assessments++; return approvingTestAssessor().assess(input); } }),
    recoveryPlannerFactory: () => ({ decide: async input => {
      recoveries++; assert.equal(input.canonicalGap?.origin, "execution_diagnostic");
      return { actionId: input.action.id, expectedActionRevision: input.action.revision, decision: "fail", rationale: "No changed execution strategy.", evidenceRefs: [] };
    } }),
  });
  const run = await runs.execute("owner", "Return the observed number");
  const events = await runs.events("owner", run.id);
  assert.equal(run.status, "failed");
  assert.equal(assessments, 0);
  assert.equal(recoveries, 1);
  assert.ok(events.some(e => e.type === "execution.diagnostic_recorded"));
  assert.equal(events.some(e => e.type === "terminal.delivery_committed"), false);
  const state = await new CanonicalRunStateRepository(db).get(run.id);
  assert.ok(state.gaps.some(gap => gap.origin === "execution_diagnostic"));
});

test("a repair changes construction capabilities and consumes the original committed upload without reacquisition", async t => {
  const root = await mkdtemp(join(tmpdir(), "lifecycle-source-repair-"));
  const db = new AppDatabase(":memory:");
  t.after(async () => { await db.close(); await rm(root, { recursive: true, force: true }); });
  let sourceId = "", reads = 0, initialTurns = 0, repairTurns = 0, recoveries = 0, assessments = 0;
  const goal = "Create an HTML report from the uploaded amount, preserving the source facts.";
  const runs = new RunService({ database: db, skills: new SkillService(db), workspaceRoot: root,
    plannerFactory: () => ({ plan: async () => ({ goal, selectedSkillIds: [], steps: [{ id: "report", objective: goal,
      role: "produce", dependencies: [], skillIds: [], requiredCapabilities: ["uploaded_source_read", "workspace_artifact_write", "artifact_acceptance"],
      sourceConstraint: { requiredUploadedSourceIds: [sourceId] }, targetIds: ["report"],
      evidenceContract: { requiredKinds: ["source_summary", "artifact_path", "artifact_non_empty"], caveatPolicy: "mark_unverified_facts" },
      successCriteria: [{ id: "content", description: goal, source: "task", verification: "model_judged" }] }] }) }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
        mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal, evidenceStrategy: "source_grounded",
        sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
          deliverables: [{ targetId: "report", purpose: goal, expectedArtifactCount: 1, action: "create", kind: "html", format: "html", surface: "workspace_artifact" }] },
      } }] };
      if (recoveries === 0) {
        initialTurns++;
        if (initialTurns === 1) { reads++; return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "source-read", name: "read_source", arguments: { sourceId } }] }; }
        return { content: "Construction did not produce a file.", finishReason: "stop", toolCalls: [] };
      }
      repairTurns++;
      if (repairTurns === 1) {
        assert.match(request.runtimeContext?.content ?? "", /Amount: 42/);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "repair-write", name: "computer_write_file",
          arguments: { path: "report.html", deliveryTargetId: "report", content: "<!doctype html><html><body>Amount: 42</body></html>" } }] };
      }
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `repair-verify-${repairTurns}`, name: "verify_artifact_acceptance", arguments: { artifactPath: "report.html" } }] };
    } }),
    assessorFactory: () => ({ assess: async input => {
      assessments++;
      const base = await approvingTestAssessor().assess(input);
      if (input.step.role === "repair") {
        assert.ok(input.evidence.toolCalls.some(call => call.toolCallId === "source-read" && call.resultRef));
        assert.match(input.reviewContents?.[0]?.content ?? "", /42/);
        return base;
      }
      return { ...base, approved: false, feedback: "No report exists; change construction method.",
        criteria: base.criteria.map(c => c.criterionId === "content" ? { ...c, satisfied: false } : c),
        failedBoundary: { stepId: input.step.id, missingEvidenceKinds: ["artifact_path", "artifact_non_empty"],
          violatedSkillRequirements: [], reusableEvidenceRefs: [input.evidence.toolCalls[0]!.resultRef!.resultId],
          suggestedRepairShape: "revise_plan", repairPrerequisite: "existing_evidence" } };
    } }),
    recoveryPlannerFactory: () => ({ decide: async input => {
      recoveries++;
      const repair = repairLeafForFailedBoundary(input.plan!.steps.find(s => s.id === input.failedBoundary!.stepId)!, input.failedBoundary!, input.plan!.version);
      return { actionId: input.action.id, expectedActionRevision: input.action.revision, decision: "revise_plan", rationale: "Use workspace construction and retain the acquired upload.", evidenceRefs: [],
        planRevision: { schema: "agentloop.outcomePlan/v2", shape: "recovery_patch", goal, selectedSkillIds: [],
          steps: [{ ...repair, requiredCapabilities: ["workspace_artifact_write", "artifact_acceptance", "workspace_file_read"] }] } };
    } }),
    planRevisionAssessorFactory: () => ({ assess: async () => ({ approved: true, feedback: "", evidenceRefs: [] }) }),
  });
  const uploaded = await runs.uploadSource("owner", { originalName: "facts.txt", content: Buffer.from("Amount: 42\n") });
  sourceId = uploaded.id;
  const run = await runs.executeConversation("owner", goal, { sourceIds: [sourceId], allowDangerousTools: true });
  const events = await runs.events("owner", run.id);
  assert.equal(run.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
  assert.equal(reads, 1);
  assert.equal(recoveries, 1);
  assert.equal(assessments, 2);
  const plan = await new PlanRepository(db).getByRun(run.id);
  const repair = plan.steps.find(s => s.role === "repair")!;
  assert.ok(repair.executionBinding.requiredCapabilities.includes("uploaded_source_read"));
  assert.ok(repair.executionBinding.inputResultRefs?.length);
  const restored = await new PlanRepository(db).assessments(plan.id);
  assert.ok(restored.at(-1)?.reviewBinding?.snapshot.id);
});
