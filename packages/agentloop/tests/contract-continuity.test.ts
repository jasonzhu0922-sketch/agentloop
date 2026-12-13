import { deriveDecisionWorkingSet } from "../src/runtime/decision-working-set.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRuntimeClock, resolveTemporalScope, reviseTemporalScope, parseResolvedTemporalScope, withRuntimeClock } from "../src/runtime/runtime-clock.ts";
import { resolverRepairMessages } from "../src/runtime/resolver-repair.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { createRuntimeObservation } from "../src/runtime/observation-identity.ts";
import { jsonQueryReadState, deriveJsonReadCoverage } from "../src/runtime/json-read-state.ts";
import { createCanonicalRunState, proposeTemporalScopeRevision, temporalReassessmentStepIds, acceptedCanonicalDelivery } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { parseRecoveryDecision } from "../src/runtime/recovery-planning.ts";
import { buildRecoveryRevision } from "../src/planning/recovery-revision.ts";
import { goalCriterionBasis } from "../src/planning/criterion-basis.ts";

const clock = createRuntimeClock(Date.parse("2026-12-04T10:00:00Z"), "Asia/Shanghai");
const scope = (expression: string, alignment: string, rest: object, reference = clock) => resolveTemporalScope({ expression, basis: "runtime_clock", alignment, ...rest }, reference, [expression]);

test("calendar years, quarters and rolling years are distinct at leap/year boundaries", () => {
  assert.equal(scope("今年", "calendar_year", { startPeriodOffset: 0, endAtReferenceInstant: true }).startInclusive, "2025-12-31T16:00:00.000Z");
  assert.throws(() => scope("今年", "calendar_month", { startMonthOffset: 0, endAtReferenceInstant: true }), /requires calendar_year/);
  assert.throws(() => scope("this year", "calendar_day", { startDayOffset: 0, endDayOffset: 1 }), /requires calendar_year/);
  const leap = createRuntimeClock(Date.parse("2024-02-29T12:00:00Z"), "Asia/Shanghai");
  assert.equal(scope("rolling year", "rolling_year", {}, leap).startInclusive, "2023-02-28T12:00:00.000Z");
  const natural = scope("current year", "calendar_year", { startPeriodOffset: 0, endPeriodOffset: 1 }, leap);
  assert.equal(natural.startInclusive, "2023-12-31T16:00:00.000Z");
  assert.equal(natural.endExclusive, "2024-12-31T16:00:00.000Z");
  const rollingGap = scope("rolling year", "rolling_year", {}, createRuntimeClock(Date.parse("2027-03-08T07:30:00Z"), "America/New_York"));
  assert.equal(rollingGap.startInclusive, "2026-03-08T07:30:00.000Z", "missing 02:30 local anniversary shifts forward through the DST gap");
  const rollingFold = scope("rolling year", "rolling_year", {}, createRuntimeClock(Date.parse("2027-11-01T05:30:00Z"), "America/New_York"));
  assert.equal(rollingFold.startInclusive, "2026-11-01T05:30:00.000Z", "ambiguous 01:30 local anniversary selects the earlier fold");
  assert.equal(scope("previous quarter", "calendar_quarter", { startPeriodOffset: -1, endPeriodOffset: 0 }, createRuntimeClock(Date.parse("2026-01-01T01:00:00Z"), "Asia/Shanghai")).startInclusive, "2025-09-30T16:00:00.000Z");
  assert.equal(scope("next quarter", "calendar_quarter", { startPeriodOffset: 1, endPeriodOffset: 2 }).startInclusive, "2026-12-31T16:00:00.000Z");
});

test("day/month compatibility preserves DST, month end and explicit historical/domain intervals", () => {
  const dst = createRuntimeClock(Date.parse("2026-03-08T16:00:00Z"), "America/New_York");
  const day = scope("today", "calendar_day", { startDayOffset: 0, endDayOffset: 1 }, dst);
  assert.equal(Date.parse(day.endExclusive) - Date.parse(day.startInclusive), 23 * 3600000);
  const fall = scope("today", "calendar_day", { startDayOffset: 0, endDayOffset: 1 }, createRuntimeClock(Date.parse("2026-11-01T17:00:00Z"), "America/New_York"));
  assert.equal(Date.parse(fall.endExclusive) - Date.parse(fall.startInclusive), 25 * 3600000);
  const month = scope("month", "calendar_month", { startMonthOffset: -1, endMonthOffset: 0 }, createRuntimeClock(Date.parse("2024-03-31T10:00:00Z"), "Asia/Kathmandu"));
  assert.equal(month.startInclusive, "2024-01-31T18:15:00.000Z");
  assert.equal(month.endExclusive, "2024-02-29T18:15:00.000Z");
  const explicit = resolveTemporalScope({ expression: "fiscal interval", basis: "user_explicit", timeZone: "UTC", startInclusive: "2024-04-01T00:00:00Z", endExclusive: "2025-04-01T00:00:00Z" }, clock, ["Use the authorized fiscal interval"]);
  assert.equal(explicit.provenance?.authority, "derived_interpretation");
  assert.equal(explicit.startInclusive, "2024-04-01T00:00:00.000Z");
  assert.throws(() => resolveTemporalScope({ expression: "dated interval", basis: "user_explicit", startInclusive: "2024-02-30T00:00:00Z", endExclusive: "2025-01-01T00:00:00Z" }, clock, ["dated interval"]), /Invalid calendar/);
});

test("scope corrections preserve immutable clock and prior interpretations across reconstruction", () => {
  const old = { expression: "今年", basis: "runtime_clock" as const, timeZone: clock.timeZone, anchorDateTimeIso: clock.anchorDateTimeIso, alignment: "calendar_month" as const, startInclusive: "2026-11-30T16:00:00.000Z", endExclusive: clock.anchorDateTimeIso };
  const saved = JSON.stringify(old);
  const revision = { expectedVersion: 1, reason: "The derived unit conflicts with the quoted calendar unit", evidenceRefs: ["user-quote"], scope: { expression: "今年", basis: "runtime_clock", alignment: "calendar_year", startPeriodOffset: 0, endAtReferenceInstant: true } };
  const corrected = reviseTemporalScope(parseResolvedTemporalScope(JSON.parse(saved)), revision, clock, ["今年"]);
  assert.equal(corrected.anchorDateTimeIso, old.anchorDateTimeIso);
  assert.equal(corrected.interpretationVersion, 2);
  assert.equal(corrected.corrections?.[0]?.rangeChanged, true);
  assert.deepEqual(corrected.corrections?.[0]?.previous, old);
  assert.equal(JSON.stringify(old), saved);
  assert.throws(() => reviseTemporalScope(corrected, revision, clock, ["今年"]), /stale/);
  const equivalent = reviseTemporalScope(corrected, { ...revision, expectedVersion: 2, reason: "Clarify the same interval" }, clock, ["今年"]);
  assert.equal(equivalent.corrections?.at(-1)?.rangeChanged, false);
  assert.equal(parseResolvedTemporalScope(JSON.parse(JSON.stringify(equivalent)))?.interpretationVersion, 3);
  assert.match(withRuntimeClock({ runId: "fixture", phase: "planning", systemPrompt: "Plan", tools: [], messages: [] }, clock, equivalent).systemPrompt, /revisable interpretation, not user confirmation/);
});

function recoveryFixture() {
  const state = createCanonicalRunState({ runId: "continuity", userInput: "Explain the fixture with its original source.", understanding: understandTask({ objective: "Explain the fixture with its original source.", resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "answer", requiresExecution: true, deliverables: [{ targetId: "answer", purpose: "Explain the fixture with its original source.", expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] } }) });
  const targetIds = Object.keys(state.targets);
  const criterion = { id: "host-result-scope", description: "Preserve original source provenance", source: "planner" as const, blocking: true, verification: "model_judged" as const,
    basis: goalCriterionBasis(state, targetIds, "necessary_condition", "The explanation needs its original source") };
  const plan = admitPlan({ runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: new Set(), proposal: { goal: state.intent.userInput, selectedSkillIds: [], steps: [{ id: "original", objective: state.intent.userInput, dependencies: [], skillIds: [], requiredCapabilities: ["conversation_delivery"], targetIds, successCriteria: [criterion] }] } });
  const proposal = { basePlanVersion: plan.version, goal: plan.goal, selectedSkillIds: [], retainedStepIds: [], stepReplacements: [{ stepId: "original", replacementStepId: "replacement" }], steps: [{ id: "replacement", objective: "Use a new strategy with the same evidence obligations", dependencies: [], skillIds: [], requiredCapabilities: ["conversation_delivery"], targetIds, successCriteria: [], retainedCriterionRefs: [{ stepId: "original", criterionId: criterion.id }] }] };
  const call = (planRevision: unknown) => ({ id: "revision", name: "submit_recovery_decision", arguments: { actionId: "repair", expectedActionRevision: 1, decision: "revise_plan", rationale: "Change strategy", evidenceRefs: [], planRevision } });
  return { state, plan, criterion, proposal, call };
}

test("general recovery copies host conditions exactly and permits explicit assessed changes", () => {
  const f = recoveryFixture();
  const parsed = parseRecoveryDecision(f.call(f.proposal), f.state, f.plan).planRevision!;
  const expanded = buildRecoveryRevision(parsed, f.plan);
  assert.deepEqual(expanded.steps[0]!.successCriteria, [f.criterion]);
  assert.deepEqual(buildRecoveryRevision(f.proposal, f.plan).steps[0]!.successCriteria, [f.criterion], "host-authored plans use the same boundary");
  const admitted = admitPlan({ runId: f.state.runId, canonicalState: f.state, currentPlan: f.plan, proposal: expanded, availableSkills: [], availableToolNames: new Set() });
  assert.deepEqual(admitted.steps[0]!.successCriteria.find(c => c.id === f.criterion.id), f.criterion);
  assert.throws(() => buildRecoveryRevision({ ...f.proposal, basePlanVersion: 99 }, f.plan), /stale/);
  assert.throws(() => buildRecoveryRevision({ ...f.proposal, basePlanVersion: undefined }, f.plan), /require basePlanVersion/);
  const altered = { ...f.proposal, steps: [{ ...f.proposal.steps[0]!, retainedCriterionRefs: [], successCriteria: [{ ...f.criterion, blocking: false }] }] };
  assert.throws(() => buildRecoveryRevision(altered, f.plan), /changes an admitted definition/);
  const explicit = { ...altered, steps: [{ ...altered.steps[0]!, criterionChanges: [{ stepId: "original", criterionId: f.criterion.id, rationale: "Authorized evidence establishes a different verification method; independent assessment must judge it", targetIds: f.proposal.steps[0]!.targetIds }] }] };
  assert.equal(buildRecoveryRevision(explicit, f.plan).steps[0]!.successCriteria[0]!.blocking, false);
  assert.throws(() => buildRecoveryRevision({ ...f.proposal, steps: [{ ...f.proposal.steps[0]!, targetIds: [] }] }, f.plan), /target ownership|changes targetIds/);
});

test("paged read state distinguishes final-window values from whole-source coverage", () => {
  const observation = (offset: number, count: number, version = "a".repeat(64), permission = "scope-a") => {
    const body = { schema: "agentloop.jsonRead/v1", path: "neutral.json", sha256: version, queries: [{ found: true, sourcePointer: "/items", resultPointer: "/queries/0/value", offset, returned: count, totalItems: 12, nextOffset: offset + count === 12 ? null : offset + count, complete: false, value: Array.from({ length: count }, (_, i) => offset + i) }] };
    const runtimeObservation = createRuntimeObservation({ capability: "file.read", recipeVersion: "v1", implementationVersion: "v1", arguments: { offset, count }, dependencies: [{ path: "neutral.json", sha256: version, bytes: 100 }], sourceScope: { permission } }, body, [{ role: "value", pointer: "/queries" }]);
    return { position: offset, toolCallId: `page-${offset}-${version}`, name: "computer_read_file", content: JSON.stringify(body), isError: false, runtimeObservation,
      executionOutcome: { invocationStatus: "completed" as const, operationStatus: "succeeded" as const } };
  };
  const last = JSON.parse(observation(8, 4).content).queries[0];
  assert.deepEqual(jsonQueryReadState(last), { schema: "agentloop.jsonQueryReadState/v1", valuesComplete: true, itemRange: { start: 8, end: 12 }, hasMore: false, sourceComplete: false });
  assert.equal(jsonQueryReadState({ ...last, valueOmitted: true }).valuesComplete, false);
  const pages = [observation(0, 8), observation(8, 4)];
  const merged = deriveJsonReadCoverage(pages);
  assert.deepEqual(merged[0]!.ranges, [{ start: 0, end: 12 }]); assert.equal(merged[0]!.sourceCovered, true);
  const repeated = deriveJsonReadCoverage([...pages, ...Array.from({ length: 160 }, (_, index) => ({ ...pages[0]!, toolCallId: `repeat-${index}` }))]);
  assert.equal(repeated[0]!.toolCallIds.length, 2, "repeated identical observations do not expand the coverage view");
  const workingSet = deriveDecisionWorkingSet({ runId: "coverage", messages: [], records: { observations: pages,
    checkpoints: pages.map((page, index) => ({ position: index * 2, content: "", toolCalls: [{ id: page.toolCallId, name: page.name, arguments: {} }], basis: { identity: { runId: "coverage", planId: "plan", stepId: "step" }, toolEffects: { computer_read_file: "read" } } as any })) } });
  assert.equal(workingSet.view.jsonReadCoverage?.[0]?.sourceCovered, true, "the ordinary execution/recovery projection receives the same derived coverage");
  const splitScopes = deriveDecisionWorkingSet({ runId: "coverage", messages: [], records: { observations: pages,
    checkpoints: pages.map((page, index) => ({ position: index * 2, content: "", toolCalls: [{ id: page.toolCallId, name: page.name, arguments: {} }], basis: { identity: { runId: "coverage", planId: "plan", stepId: `leaf-${index}` }, toolEffects: { computer_read_file: "read" } } as any })) } });
  assert.equal(splitScopes.view.jsonReadCoverage?.length, 2);
  assert.ok(splitScopes.view.jsonReadCoverage?.every(coverage => !coverage.sourceCovered), "legacy transcripts never merge windows across leaves");
  assert.equal(deriveJsonReadCoverage([pages[0]!, observation(8, 4, "b".repeat(64))]).length, 2);
  assert.equal(deriveJsonReadCoverage(pages, [{ path: "neutral.json", sha256: "b".repeat(64), presence: "present" }])[0]!.sourceVersionStatus, "superseded");
  assert.equal(deriveJsonReadCoverage([pages[0]!, observation(8, 4, undefined, "scope-b")]).length, 2);
  assert.deepEqual(deriveJsonReadCoverage([{ ...pages[0]!, runtimeObservation: undefined }]), []);
});

test("unexecuted resolver rejections reach real HTTP wire as diagnostics, never invalid tool arguments", async t => {
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify(req.url?.includes("responses")
      ? { id: "resp_fixture", object: "response", status: "completed", model: "neutral", output: [{ id: "msg_fixture", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Correction received", annotations: [] }] }] }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Correction received" } }] }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  for (const Adapter of [OpenAICompatibleModel, ResponsesModel]) for (const promptLayout of ["legacy", "stable-prefix-v1", "history-prefix-v1"] as const) {
  const model = new Adapter({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "local-fixture", model: "neutral", contextWindowTokens: 32000, maxOutputTokens: 2000, maxAttempts: 1, promptLayout });
  for (const arguments_ of [{ mode: "invalid" }, '{"mode":"invalid"}', JSON.stringify('{"mode":"invalid"}'), "not JSON", [1], null]) {
    const response = { content: "unexecuted proposal", finishReason: "tool_calls" as const, toolCalls: [{ id: "invalid", name: "resolve", arguments: arguments_ }] };
    const messages = resolverRepairMessages(response, "mode must be valid");
    assert.equal(JSON.parse(messages[0]!.content).operationExecuted, false);
    assert.deepEqual(JSON.parse(messages[0]!.content).rejectedResponse.toolCalls[0].arguments, arguments_);
    await model.complete({ runId: "wire-fixture", phase: "planning", systemPrompt: "Correct the resolver", messages, tools: [{ name: "resolve", description: "Resolve", inputSchema: { type: "object" } }] });
    const body = requests.at(-1);
    const wireMessages = body.messages ?? body.input;
    assert.equal(wireMessages.some((m: any) => m.tool_calls || m.role === "tool" || m.type === "function_call" || m.type === "function_call_output"), false);
    assert.ok(JSON.stringify(body).includes('operationExecuted'));
    assert.equal(body.promptLayout, undefined);
  }
  }
  assert.equal(requests.length, 36);
});

test("a temporal correction crosses actual recovery, canonical commit, execution and independent assessment", async t => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { AppDatabase } = await import("../src/storage/database.ts");
  const { SkillService } = await import("../src/skills/skill-service.ts");
  const { RunService } = await import("../src/runtime/run-service.ts");
  const { CanonicalRunStateRepository } = await import("../src/runtime/canonical-run-state-repository.ts");
  const { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } = await import("./runtime-test-helpers.ts");
  const database = new AppDatabase(":memory:");
  const root = await mkdtemp(join(tmpdir(), "continuity-time-"));
  t.after(async () => { database.close(); await rm(root, { recursive: true, force: true }); });
  const goal = "Explain the current review period using the authorized calendar definition.";
  let revisionAssessments = 0, correctedExecutions = 0;
  const runs = new RunService({ database, skills: new SkillService(database), workspaceRoot: root, assessmentMode: "model", maxSteps: 4,
    clock: () => Date.parse(clock.anchorDateTimeIso), timeZone: clock.timeZone,
    plannerFactory: singleStepTestPlanner,
    assessorFactory: () => ({ assess: async input => {
      const result = await approvingTestAssessor().assess(input);
      if (input.step.id === "correct-period") return result;
      return { ...result, approved: false, criteria: result.criteria.map(c => ({ ...c, satisfied: false })), feedback: "The authorized review calendar is a natural year; revise the derived interval.",
        failedBoundary: { stepId: input.step.id, suggestedRepairShape: "revise_plan" as const, repairPrerequisite: "existing_evidence" as const, missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [] } };
    } }),
    planRevisionAssessorFactory: () => ({ assess: async input => {
      revisionAssessments++;
      assert.equal(input.canonicalState?.intent.turnResolution?.temporalScope?.interpretationVersion, 2);
      assert.equal(input.canonicalState?.intent.turnResolution?.temporalScope?.startInclusive, "2025-12-31T16:00:00.000Z");
      const persisted = await new CanonicalRunStateRepository(database).get(input.runId);
      assert.equal(persisted.intent.turnResolution?.temporalScope?.interpretationVersion, 1, "proposed corrections are not effective before admission");
      return { approved: true, feedback: "The authorized generic calendar definition supports the corrected interval.", evidenceRefs: [] };
    } }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      const name = request.tools[0]?.name;
      if (name === "resolve_conversation_turn") return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name, arguments: {
        mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal, evidenceStrategy: "none",
        taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "answer", requiresExecution: true, deliverables: [{ targetId: "period", purpose: goal, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] },
        sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        temporalScope: { expression: "current review period", basis: "runtime_clock", alignment: "calendar_month", startMonthOffset: 0, endAtReferenceInstant: true },
      } }] };
      if (name === "submit_recovery_decision") {
        const schema = request.tools[0]!.inputSchema as any;
        assert.ok(schema.properties.planRevision.properties.temporalScopeRevision.properties.scope.properties.alignment.enum.includes("calendar_year"), "recovery exposes the same typed temporal units as the resolver");
        const context = JSON.parse(request.runtimeContext!.content);
        const step = context.currentPlan.steps.find((value: any) => value.id === "test-step");
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "correct", name, arguments: { actionId: context.recoveryAction.id, expectedActionRevision: context.recoveryAction.revision, decision: "revise_plan", rationale: "Correct the derived calendar interpretation", evidenceRefs: [],
          planRevision: { goal, selectedSkillIds: [], retainedStepIds: [], basePlanVersion: context.currentPlan.version,
            temporalScopeRevision: { expectedVersion: 1, scope: { expression: "current review period", basis: "runtime_clock", alignment: "calendar_year", startPeriodOffset: 0, endAtReferenceInstant: true }, reason: "Authorized review calendar is a natural year", evidenceRefs: [] },
            stepReplacements: [{ stepId: step.id, replacementStepId: "correct-period" }], steps: [{ id: "correct-period", objective: goal, dependencies: [], skillIds: [], requiredCapabilities: ["conversation_delivery"], targetIds: step.executionBinding.targetIds, successCriteria: [], retainedCriterionRefs: step.successCriteria.map((c: any) => ({ stepId: step.id, criterionId: c.id })) }] },
        } }] };
      }
      if (request.systemPrompt.includes('"interpretationVersion":2')) {
        correctedExecutions++; assert.match(request.systemPrompt, /2025-12-31T16:00:00.000Z/);
        return { content: "The review period begins on January 1 in the configured time zone and ends at the fixed reference instant.", finishReason: "stop", toolCalls: [] };
      }
      return { content: "The review period begins in the current month.", finishReason: "stop", toolCalls: [] };
    } }),
  });
  const run = await runs.executeConversation("owner", goal);
  assert.equal(run.status, "completed", JSON.stringify((await runs.events("owner", run.id)).filter(event => /rejected|failed/.test(event.type))));
  const final = await new CanonicalRunStateRepository(database).get(run.id);
  assert.equal(final.intent.runtimeClock?.anchorDateTimeIso, clock.anchorDateTimeIso);
  assert.equal(final.intent.turnResolution?.temporalScope?.interpretationVersion, 2);
  assert.equal(revisionAssessments, 1); assert.ok(correctedExecutions > 0);
  const applied = (await runs.events("owner", run.id)).find(event => event.type === "recovery.plan_revision_applied");
  assert.equal((applied?.data.temporalScope as any)?.interpretationVersion, 2);
  // A second fixture branch uses the actually committed accepted state to
  // verify invalidation, without rewriting or reopening the finished Run.
  const activeFixture = { ...final, terminal: undefined, phase: "executing" as const };
  const oldClaims = JSON.stringify(activeFixture.targets.period!.claims);
  assert.ok(acceptedCanonicalDelivery(activeFixture.targets.period!));
  const correction = { expectedVersion: 2, scope: { expression: "current review period", basis: "runtime_clock", alignment: "calendar_quarter", startPeriodOffset: 0, endAtReferenceInstant: true }, reason: "The authorized review calendar is quarterly", evidenceRefs: [] };
  const reopened = proposeTemporalScopeRevision(activeFixture, correction);
  assert.equal(acceptedCanonicalDelivery(reopened.targets.period!), undefined);
  assert.equal(JSON.stringify(reopened.targets.period!.claims), oldClaims);
  const { PlanRepository } = await import("../src/planning/plan-repository.ts");
  const currentPlan = await new PlanRepository(database).getByRun(run.id);
  assert.deepEqual(temporalReassessmentStepIds(reopened, currentPlan), ["correct-period"]);
  const original = currentPlan.steps.find(step => step.id === "correct-period")!;
  const proposed = buildRecoveryRevision({ goal, basePlanVersion: currentPlan.version, selectedSkillIds: [], retainedStepIds: [], shape: "recovery_patch", temporalScopeRevision: correction,
    stepReplacements: [{ stepId: original.id, replacementStepId: "reassess-period" }],
    steps: [{ id: "reassess-period", objective: goal, dependencies: [], skillIds: [], requiredCapabilities: ["conversation_delivery"], targetIds: original.executionBinding.targetIds,
      successCriteria: [], retainedCriterionRefs: original.successCriteria.filter(c => !c.id.startsWith("delivery_target:")).map(c => ({ stepId: original.id, criterionId: c.id })) }] }, currentPlan);
  const readmitted = admitPlan({ runId: run.id, canonicalState: reopened, currentPlan, proposal: proposed, availableSkills: [], availableToolNames: new Set() });
  await assert.rejects(new PlanRepository(database).validateRevision({ planId: currentPlan.id, expectedVersion: currentPlan.version, proposal: readmitted, retiredStepIds: [original.id], reassessmentStepIds: [original.id], reason: correction.reason, actionId: "fixture-validation" }), /requires a temporal correction/);
  const activeDatabase = new AppDatabase(":memory:");
  try {
    await activeDatabase.prepare("INSERT INTO runs(id,owner_user_id,depth,allow_dangerous_tools,status,input,created_at) VALUES (?,'owner',0,0,'running',?,1)").run(run.id, goal);
    await new PlanRepository(activeDatabase).create({ ...currentPlan, steps: currentPlan.steps.filter(step => step.retiredAt === undefined) });
    await new CanonicalRunStateRepository(activeDatabase).create(activeFixture);
    await new PlanRepository(activeDatabase).validateRevision({ planId: currentPlan.id, expectedVersion: currentPlan.version, proposal: readmitted, retiredStepIds: [original.id], reassessmentStepIds: [original.id], temporalScopeRevision: correction, reason: correction.reason, actionId: "fixture-validation" });
  } finally { activeDatabase.close(); }
  assert.throws(() => proposeTemporalScopeRevision(final, correction), /terminal|mutat|completed/i, "finished Runs cannot mutate their interpretation");
});

test("incremental replacement inherits authoritative inputs, ownership and condition metadata without repetition", () => {
  const f = recoveryFixture();
  const revision = { basePlanVersion: f.plan.version, retainedStepIds: [], stepReplacements: f.proposal.stepReplacements,
    steps: [{ id: "replacement", objective: "Explain with a different strategy", dependencies: [], skillIds: [], requiredCapabilities: ["conversation_delivery"] }] };
  const parsed = parseRecoveryDecision(f.call(revision), f.state, f.plan).planRevision!;
  assert.equal(parsed.goal, f.plan.goal);
  assert.deepEqual(parsed.steps[0]!.successCriteria, [f.criterion]);
  assert.deepEqual(parsed.steps[0]!.targetIds, f.plan.steps[0]!.executionBinding.targetIds);
  assert.deepEqual(buildRecoveryRevision(parsed, f.plan).steps[0]!.successCriteria, [f.criterion]);
  assert.throws(() => parseRecoveryDecision(f.call({ ...revision, basePlanVersion: 999 }), f.state, f.plan), /stale/);
});

test("legacy replacement cannot silently remove an admitted condition or source contract", () => {
  const f = recoveryFixture();
  const changed = { ...f.proposal, steps: [{ ...f.proposal.steps[0]!, retainedCriterionRefs: [],
    successCriteria: [{ id: "different", description: "A weaker unrelated result", source: "planner" as const }] }] };
  assert.throws(() => buildRecoveryRevision(changed, f.plan), /explicit criterionChanges/);
  const sourcePlan = { ...f.plan, steps: f.plan.steps.map(step => ({ ...step, executionBinding: { ...step.executionBinding, requiredUploadedSourceIds: ["source-a"] } })) };
  assert.throws(() => buildRecoveryRevision({ ...f.proposal, steps: [{ ...f.proposal.steps[0]!, sourceConstraint: { requiredUploadedSourceIds: [] } }] }, sourcePlan), /contractChanges/);
});

test("replacement contract changes remain explicit and inherited Result inputs do not create grants", () => {
  const f = recoveryFixture();
  const result = { schema: "agentloop.resultRef/v1" as const, resultId: "rr_00000000-0000-0000-0000-000000000001" };
  const original = f.plan.steps[0]!;
  const plan = { ...f.plan, steps: [{ ...original, executionBinding: { ...original.executionBinding,
    inputResultRefs: [result], requiredToolSourceIds: ["source-a"], requiredUploadedSourceIds: ["uploaded-a"], requiredVisibleDirectoryIds: ["visible_dir_1"] } }] };
  const revision = { basePlanVersion: plan.version, retainedStepIds: [], stepReplacements: f.proposal.stepReplacements,
    steps: [{ id: "replacement", objective: "New strategy", dependencies: [], skillIds: [], requiredCapabilities: ["conversation_delivery"] }] };
  const parsed = parseRecoveryDecision(f.call(revision), f.state, plan).planRevision!;
  assert.deepEqual(parsed.steps[0]!.inputResultRefs, [result]);
  assert.deepEqual(parsed.steps[0]!.sourceConstraint, { requiredToolSourceIds: ["source-a"], requiredUploadedSourceIds: ["uploaded-a"], requiredVisibleDirectoryIds: ["visible_dir_1"] });
  const proposal = { ...parsed, steps: [{ ...parsed.steps[0]!, contractChanges: [{ field: "inputResultRefs" as const, rationale: "A different authorized input is needed; admission must check it" }], inputResultRefs: [] }] };
  assert.deepEqual(buildRecoveryRevision(proposal, plan).steps[0]!.inputResultRefs, []);
});

test("recovery progress ignores rewritten justification and unrelated valid fields", async () => {
  const { recoveryRejectionProgressKey } = await import("../src/runtime/recovery-planning.ts");
  const base = { attempt: 1, stage: "parse", code: "PLANNING_ERROR", feedback: "Duplicate id", evidenceRefs: [],
    correction: { invalidField: "planRevision.steps[].id" } as any,
    proposal: { rationale: "First rationale", evidenceRefs: [], planRevision: { steps: [{ id: "bad", objective: "same" }] } } };
  assert.equal(recoveryRejectionProgressKey(base), recoveryRejectionProgressKey({ ...base,
    proposal: { ...base.proposal, rationale: "Very different words", planRevision: { steps: [{ id: "bad", objective: "Different valid wording" }] } } }));
  assert.notEqual(recoveryRejectionProgressKey(base), recoveryRejectionProgressKey({ ...base, proposal: { ...base.proposal, evidenceRefs: ["new-observation"] } }));
});


test("legacy full replacement inherits omitted source constraints without treating empty optional arrays as a change", () => {
  const f = recoveryFixture();
  const old = f.plan.steps[0]!;
  const plan = { ...f.plan, steps: [{ ...old, executionBinding: { ...old.executionBinding, requiredToolSourceIds: ["source-a"] } }] };
  const legacy = { ...f.proposal, stepReplacements: undefined };
  assert.deepEqual(buildRecoveryRevision(legacy, plan).steps[0]!.sourceConstraint, {
    requiredToolSourceIds: ["source-a"], requiredUploadedSourceIds: old.executionBinding.requiredUploadedSourceIds, requiredVisibleDirectoryIds: old.executionBinding.requiredVisibleDirectoryIds,
  });
  assert.doesNotThrow(() => buildRecoveryRevision({ ...f.proposal, steps: [{ ...f.proposal.steps[0]!, sourceConstraint: { requiredToolSourceIds: ["source-a"] } }] }, plan));
});

test("malformed recovery reference shapes remain structured parse diagnostics", () => {
  const f = recoveryFixture();
  for (const stepReplacements of [{ stepId: "original" }, [null], [{ stepId: "original" }]]) {
    assert.throws(() => parseRecoveryDecision(f.call({ ...f.proposal, stepReplacements }), f.state, f.plan), (error: any) => error.code === "PLANNING_ERROR");
  }
});

test("technical recovery transport exposes a replacement strategy without inviting repeated business fields", async () => {
  const { ModelRecoveryPlanner } = await import("../src/runtime/recovery-planning.ts");
  const f = recoveryFixture();
  let called = false;
  const planner = new ModelRecoveryPlanner({ limits: { contextWindowTokens: 64000, maxOutputTokens: 4000 }, complete: async request => {
    called = true;
    const revision = (request.tools[0]!.inputSchema as any).properties.planRevision;
    const variants = revision.properties.steps.items.oneOf;
    const inherited = variants.find((variant: any) => variant.properties.contractMode.const === "inherit_replacement");
    assert.ok(inherited);
    for (const field of ["targetIds", "sourceConstraint", "inputResultRefs", "requiredFacts", "evidenceContract", "successCriteria"]) assert.equal(inherited.properties[field], undefined);
    return { content: "", finishReason: "tool_calls", toolCalls: [f.call({ basePlanVersion: f.plan.version, retainedStepIds: [], stepReplacements: f.proposal.stepReplacements,
      steps: [{ contractMode: "inherit_replacement", id: "replacement", objective: "Use the supplied values and correct synthesis", dependencies: [], skillIds: [], requiredCapabilities: ["conversation_delivery"] }] })] };
  } });
  const decision = await planner.decide({ runId: f.state.runId, userInput: f.state.intent.userInput, canonicalState: f.state, plan: f.plan, events: [], userResponses: [],
    action: { id: "repair", runId: f.state.runId, kind: "recovery_review", state: "recovery_required", replayPolicy: "safe", effectState: "not_started", attempt: 1, maxAttempts: 3, revision: 1, fence: 1, metadata: {}, createdAt: 1, updatedAt: 1 } });
  assert.ok(called);
  assert.deepEqual(decision.planRevision!.steps[0]!.successCriteria, [f.criterion]);
});

test("empty legacy bindings compare by their documented absence semantics without weakening nonempty bindings", () => {
  const f = recoveryFixture();
  const proposal = { ...f.proposal, steps: [{ ...f.proposal.steps[0]!, sourceConstraint: null, inputResultRefs: [] }] };
  assert.doesNotThrow(() => parseRecoveryDecision(f.call(proposal), f.state, f.plan));
  const old = f.plan.steps[0]!;
  const plan = { ...f.plan, steps: [{ ...old, executionBinding: { ...old.executionBinding, requiredUploadedSourceIds: ["source-a"] } }] };
  assert.throws(() => parseRecoveryDecision(f.call(proposal), f.state, plan), /changes sourceConstraint/);
  assert.throws(() => parseRecoveryDecision(f.call({ ...f.proposal, steps: [{ ...f.proposal.steps[0]!, contractMode: "inherit_replacement", targetIds: [] }] }), f.state, f.plan), /inherit_replacement.*targetIds/);
});


test("recovery progress compares the exact rejected contract path rather than unrelated strategy wording", async () => {
  const { recoveryRejectionProgressKey } = await import("../src/runtime/recovery-planning.ts");
  const base = { attempt: 1, stage: "parse", code: "PLAN_NOT_ADMITTED", feedback: "source changed", evidenceRefs: [],
    definitionChanges: { path: "planRevision.steps[0].sourceConstraint" },
    correction: { invalidField: "planRevision" } as any,
    proposal: { evidenceRefs: [], planRevision: { steps: [{ objective: "First strategy", sourceConstraint: null }] } } };
  assert.equal(recoveryRejectionProgressKey(base), recoveryRejectionProgressKey({ ...base,
    proposal: { evidenceRefs: [], planRevision: { steps: [{ objective: "Completely reworded strategy", sourceConstraint: null }] } } }));
  assert.notEqual(recoveryRejectionProgressKey(base), recoveryRejectionProgressKey({ ...base,
    proposal: { evidenceRefs: [], planRevision: { steps: [{ objective: "First strategy", sourceConstraint: { requiredToolSourceIds: ["source"] } }] } } }));
});


test("recovery never ignores malformed change declarations or unsupported source fields", () => {
  const f = recoveryFixture();
  for (const contractChanges of [[null], [{ field: "sourceConstraint", rationale: 7 }], [{ field: "sourceConstraint", rationale: "Reason", ignored: true }]]) {
    assert.throws(() => parseRecoveryDecision(f.call({ ...f.proposal, steps: [{ ...f.proposal.steps[0]!, contractChanges }] }), f.state, f.plan), (error: any) => error.code === "PLANNING_ERROR");
  }
  assert.throws(() => parseRecoveryDecision(f.call({ ...f.proposal, steps: [{ ...f.proposal.steps[0]!, sourceConstraint: { unauthorized: true } }] }), f.state, f.plan), /unsupported fields/);
});

test("a wrong canonical range is corrected through Recovery while already correct source coverage is preserved", async t => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { AppDatabase } = await import("../src/storage/database.ts");
  const { SkillService } = await import("../src/skills/skill-service.ts");
  const { RunService } = await import("../src/runtime/run-service.ts");
  const { CanonicalRunStateRepository } = await import("../src/runtime/canonical-run-state-repository.ts");
  const { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } = await import("./runtime-test-helpers.ts");
  const database = new AppDatabase(":memory:");
  const root = await mkdtemp(join(tmpdir(), "continuity-time-"));
  t.after(async () => { database.close(); await rm(root, { recursive: true, force: true }); });
  const goal = "Explain the single calendar month beginning five months before the reference instant.";
  let revisionAssessments = 0, correctedExecutions = 0, sourceReads = 0;
  const runs = new RunService({ database, skills: new SkillService(database), workspaceRoot: root, assessmentMode: "model", maxSteps: 4,
    clock: () => Date.parse(clock.anchorDateTimeIso), timeZone: clock.timeZone,
    tools: [{ name: "inspect_period", description: "Return the immutable observed coverage", effect: "read", inputSchema: { type: "object" },
      parse: value => value, execute: async () => { sourceReads++; return { temporalCoverage: {
        startInclusive: "2026-06-30T16:00:00.000Z", endExclusive: "2026-07-31T16:00:00.000Z", complete: true, timeZone: clock.timeZone } }; } }],
    plannerFactory: singleStepTestPlanner,
    assessorFactory: () => ({ assess: async input => {
      const result = await approvingTestAssessor().assess(input);
      if (input.step.id === "correct-period") return result;
      return { ...result, approved: false, criteria: result.criteria.map(c => ({ ...c, satisfied: false })), feedback: "The source already covers the requested single month. Correct the derived range; do not expand the source filters.",
        failedBoundary: { stepId: input.step.id, suggestedRepairShape: "revise_plan" as const, repairPrerequisite: "existing_evidence" as const, missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [] } };
    } }),
    planRevisionAssessorFactory: () => ({ assess: async input => {
      revisionAssessments++;
      assert.equal(input.canonicalState?.intent.turnResolution?.temporalScope?.interpretationVersion, 2);
      assert.equal(input.canonicalState?.intent.turnResolution?.temporalScope?.startInclusive, "2026-06-30T16:00:00.000Z");
      const persisted = await new CanonicalRunStateRepository(database).get(input.runId);
      assert.equal(persisted.intent.turnResolution?.temporalScope?.interpretationVersion, 1, "proposed corrections are not effective before admission");
      return { approved: true, feedback: "The quoted period supports the corrected interval.", evidenceRefs: [] };
    } }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      const name = request.tools[0]?.name;
      if (name === "resolve_conversation_turn") return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name, arguments: {
        mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal, evidenceStrategy: "none",
        taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "answer", requiresExecution: true, deliverables: [{ targetId: "period", purpose: goal, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] },
        sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
        temporalScope: { expression: "single calendar month", basis: "runtime_clock", alignment: "calendar_month", periodShape: "range", startMonthOffset: -5, endMonthOffset: 0 },
      } }] };
      if (name === "submit_recovery_decision") {
        const schema = request.tools[0]!.inputSchema as any;
        assert.ok(schema.properties.planRevision.properties.temporalScopeRevision.properties.scope.properties.alignment.enum.includes("calendar_year"), "recovery exposes the same typed temporal units as the resolver");
        const context = JSON.parse(request.runtimeContext!.content);
        const step = context.currentPlan.steps.find((value: any) => value.id === "test-step");
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "correct", name, arguments: { actionId: context.recoveryAction.id, expectedActionRevision: context.recoveryAction.revision, decision: "revise_plan", rationale: "Correct the derived calendar interpretation", evidenceRefs: [],
          planRevision: { goal, selectedSkillIds: [], retainedStepIds: [], basePlanVersion: context.currentPlan.version,
            temporalScopeRevision: { expectedVersion: 1, scope: { expression: "single calendar month", basis: "runtime_clock", alignment: "calendar_month", periodShape: "single", startMonthOffset: -5 }, reason: "The quoted single calendar month fixes the derived range", evidenceRefs: [] },
            stepReplacements: [{ stepId: step.id, replacementStepId: "correct-period" }], steps: [{ id: "correct-period", objective: goal, dependencies: [], skillIds: [], requiredCapabilities: ["conversation_delivery"], targetIds: step.executionBinding.targetIds, successCriteria: [], retainedCriterionRefs: step.successCriteria.map((c: any) => ({ stepId: step.id, criterionId: c.id })) }] },
        } }] };
      }
      if (!sourceReads) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "period-read", name: "inspect_period", arguments: {} }] };
      if (request.systemPrompt.includes('"interpretationVersion":2')) {
        correctedExecutions++; assert.match(request.systemPrompt, /2026-06-30T16:00:00.000Z/);
        return { content: "The review period begins on January 1 in the configured time zone and ends at the fixed reference instant.", finishReason: "stop", toolCalls: [] };
      }
      return { content: "The observed interval is July 1 through August 1, exclusive, in the configured time zone.", finishReason: "stop", toolCalls: [] };
    } }),
  });
  const run = await runs.executeConversation("owner", goal);
  assert.equal(run.status, "completed", JSON.stringify((await runs.events("owner", run.id)).filter(event => /rejected|failed/.test(event.type))));
  const final = await new CanonicalRunStateRepository(database).get(run.id);
  assert.equal(final.intent.runtimeClock?.anchorDateTimeIso, clock.anchorDateTimeIso);
  assert.equal(final.intent.turnResolution?.temporalScope?.interpretationVersion, 2);
  assert.equal(revisionAssessments, 1); assert.ok(correctedExecutions > 0);
  assert.equal(sourceReads, 1, "correct source evidence is not reacquired to fit an incorrect interpretation");
  assert.equal(final.intent.turnResolution?.temporalScope?.endExclusive, "2026-07-31T16:00:00.000Z");
  const events = await runs.events("owner", run.id);
  assert.ok(events.some(event => event.type === "candidate.temporal_scope_gap_observed"));
  const applied = (await runs.events("owner", run.id)).find(event => event.type === "recovery.plan_revision_applied");
  assert.equal((applied?.data.temporalScope as any)?.interpretationVersion, 2);
});
