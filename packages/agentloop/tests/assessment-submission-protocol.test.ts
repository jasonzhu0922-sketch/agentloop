import assert from "node:assert/strict";
import test from "node:test";
import { fromJSONSchema } from "zod";
import { ModelStepAssessor } from "../src/planning/assessor.ts";
import { assessmentRepairDetails, assessmentRepairPath, assessmentRepairTool } from "../src/planning/assessment-repair.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { AppError } from "../src/shared/errors.ts";
import type { StepAssessmentInput } from "../src/planning/contracts.ts";
import type { ModelInvocation, ModelResponse, RuntimeEvent } from "../src/runtime/contracts.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { singleStepTestPlanner } from "./runtime-test-helpers.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AssessmentCheckpoints } from "../src/runtime/assessment-checkpoint.ts";
import { runtimePersistence } from "../src/storage/runtime-records.ts";

function inputFor(domain = "research"): StepAssessmentInput {
  const output = `Report the observed ${domain} value with its uncertainty.`;
  return { runId: "protocol", planId: "plan", attempt: 1,
    canonicalState: createCanonicalRunState({ runId: "protocol", userInput: output, understanding: understandTask({ objective: output }), now: 1 }),
    step: { id: "answer", objective: output, successCriteria: [{ id: "answer", description: output, source: "task", verification: "model_judged" }],
      executionBinding: { targetIds: [] } }, skills: [], evidence: { candidateOutput: output, toolCalls: [], modelSteps: 1 },
  } as unknown as StepAssessmentInput;
}
function submission(input: StepAssessmentInput, satisfied = true): any {
  return { criteria: input.step.successCriteria.map(c => ({ criterionId: c.id, satisfied, rationale: "The supplied observation supports this judgment.",
    evidenceRefs: ["candidateOutput"], contractCheck: { status: "valid", rationale: "Matches the user request." } })),
  skills: input.skills.map(s => ({ skillId: s.id, status: "not_assessed", followed: false, rationale: "QA is outside this request.", evidenceRefs: [] })),
  claimDependencies: [], feedback: satisfied ? "" : "The requested fact is not established.", failedBoundary: null, concernResolutions: [] };
}
const call = (name: string, args: unknown): ModelResponse => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id: "submission", name, arguments: args }] });
const directive = (request: ModelInvocation) => JSON.parse(request.runtimeContext!.content.match(/<runtime_directive>\n([^\n]+)\n/)![1]!).assessmentRepair;
const context = (request: ModelInvocation) => JSON.parse(request.runtimeContext!.content.match(/<assessment_context source="server">\n([^\n]+)\n/)![1]!);

for (const domain of ["code", "research", "analysis", "document"]) test(`${domain}: first generation receives schema-derived root/row identities with no preapproved values`, async () => {
  const input = { ...inputFor(domain), skills: [{ id: "private:source", name: "source", contentHash: "hash", version: 1 } as any] }; let turns = 0;
  const result = await new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete(request) {
    turns++;
    const guide = context(request).submissionContract;
    const tool = request.tools.find(t => t.name === "submit_assessment")!;
    const schema = tool.inputSchema as any;
    assert.equal(tool.strict, true);
    assert.equal(schema.properties.arguments, undefined);
    assert.deepEqual(guide.root.requiredFields, schema.required);
    assert.deepEqual(guide.criteria.exactIds, ["answer"]);
    assert.deepEqual(guide.skills.exactIds, ["private:source"]);
    assert.deepEqual(guide.criteria.requiredRowFields, schema.properties.criteria.items.required);
    assert.equal(guide.criteria.fieldTypes.satisfied, "boolean");
    assert.equal(guide.skills.fieldTypes.followed, "boolean");
    assert.equal(JSON.stringify(guide).includes('"satisfied":true'), false);
    const args = submission(input); fromJSONSchema(schema).parse(args);
    return call(tool.name, args);
  } }).assess(input);
  assert.equal(turns, 1); assert.equal(result.approved, true);
});

test("first-generation schema describes each field's actual evidence policy and parser bounds", async () => {
  const input = { ...inputFor(), skills: [{ id: "private:source", name: "source", contentHash: "hash", version: 1 } as any] };
  let turns = 0;
  const result = await new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete(request) {
    turns++;
    const schema = request.tools.find(t => t.name === "submit_assessment")!.inputSchema as any;
    const fields = schema.properties;
    const criterion = fields.criteria.items.properties;
    const skill = fields.skills.items.properties;
    const claim = fields.claimDependencies.items.properties;
    const boundary = fields.failedBoundary.anyOf.find((branch: any) => branch.type === "object").properties;
    const concern = boundary.evidenceConcerns.items.properties;
    for (const ref of [criterion.evidenceRefs, claim.evidenceRefs, claim.scope.properties.evidenceRefs, boundary.reusableEvidenceRefs]) {
      assert.match(ref.description, /Skill instruction handles and gap-only references are NOT allowed/);
      assert.match(ref.description, /bounded examples are not an exhaustive enum/);
      assert.equal(ref.maxItems, 100);
      assert.equal(ref.items.minLength, 1); assert.equal(ref.items.maxLength, 8192);
    }
    assert.match(skill.evidenceRefs.description, /Only this Skill row may also cite its own exact/);
    assert.match(skill.evidenceRefs.description, /never another Skill's handle/);
    for (const ref of [concern.evidenceRefs, concern.affectedEvidenceRefs, fields.concernResolutions.items.properties.evidenceRefs]) {
      assert.match(ref.description, /Use only supplied tool\/Result observations/);
      assert.match(ref.description, /Candidate\/context prose and Skill instruction handles cannot establish a contradiction/);
    }
    assert.equal(concern.evidenceRefs.minItems, 1);
    assert.deepEqual(context(request).submissionContract.evidenceReferencePolicies,
      { schema: "agentloop.assessmentEvidenceReference/v1", ref: "#/evidenceReferenceContract/fieldPolicies" });
    assert.match(context(request).evidenceReferenceContract.fieldPolicies.skills, /this entry's exact skill/);
    for (const id of [criterion.criterionId, skill.skillId, boundary.stepId]) {
      assert.equal(id.minLength, 1); assert.equal(id.maxLength, 128);
    }
    const args = submission(input);
    args.skills[0].evidenceRefs = ["skill:private:source:hash"];
    fromJSONSchema(schema).parse(args);
    for (const rationale of ["", "x".repeat(4_001)]) {
      const invalid = structuredClone(args); invalid.criteria[0].rationale = rationale;
      assert.equal(fromJSONSchema(schema).safeParse(invalid).success, false);
    }
    return call("submit_assessment", args);
  } }).assess(input);
  assert.equal(turns, 1); assert.equal(result.approved, true);
  assert.deepEqual(result.skills[0]!.evidenceRefs, ["skill:private:source:hash"]);
});

for (const kind of ["wrapper", "string", "array", "empty", "mixed"] as const) test(`root structure correction: ${kind} preserves judgments and uses one complete resubmission`, async () => {
  const input = inputFor(); const valid = submission(input, false);
  const broken = kind === "wrapper" ? { arguments: JSON.stringify(valid) } : kind === "string" ? JSON.stringify(valid)
    : kind === "array" ? [valid] : kind === "empty" ? {} : { arguments: JSON.stringify(valid), criteria: valid.criteria };
  const original = structuredClone(broken); let turns = 0;
  const result = await new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete(request) {
    if (++turns === 1) return call("submit_assessment", broken);
    const repair = directive(request);
    assert.equal(repair.validationDetails.repairScope, "root");
    assert.equal(request.tools.some(t => t.name === "repair_assessment"), false);
    assert.deepEqual(repair.draft, broken);
    return call("submit_assessment", valid);
  } }).assess(input);
  assert.equal(turns, 2);
  assert.equal(result.approved, false, "structure repair never upgrades a negative substantive judgment");
  assert.equal(result.criteria[0]!.satisfied, false);
  assert.deepEqual(broken, original);
});

test("old mixed-wrapper checkpoints are reclassified before the first retry, ignoring stale /criteria diagnostics", async () => {
  const input = inputFor(); const valid = submission(input);
  const draft = { arguments: JSON.stringify(valid), criteria: valid.criteria };
  const saved = { draft, validationError: "Invalid assessment: criteria and skills must be arrays", validationDetails: { field: "criteria" } };
  assert.equal(assessmentRepairPath(saved), undefined);
  let turns = 0;
  const result = await new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete(request) {
    turns++; assert.equal(directive(request).validationDetails.repairScope, "root");
    assert.equal(request.tools.some(t => t.name === "repair_assessment"), false);
    return call("submit_assessment", valid);
  } }).assess({ ...input, assessmentRepair: saved });
  assert.equal(turns, 1); assert.equal(result.approved, true);
});

test("separate missing arrays advance from criteria to skills without rewriting prior fields", async () => {
  const input = inputFor(); const valid = submission(input);
  const { criteria, skills, ...broken } = valid;
  const draft = { ...broken, skills: null }; let turns = 0;
  const result = await new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete(request) {
    if (++turns === 1) return call("submit_assessment", draft);
    const repair = directive(request);
    const path = turns === 2 ? "/criteria" : "/skills";
    assert.equal(assessmentRepairPath(repair), path);
    assert.equal(repair.validationDetails.field, turns === 2 ? "criteria" : "skills");
    return call("repair_assessment", { path, replacementJson: JSON.stringify(turns === 2 ? criteria : skills) });
  } }).assess(input);
  assert.equal(turns, 3); assert.equal(result.approved, true);
  assert.equal(result.criteria[0]!.rationale, criteria[0].rationale);
  const legacy = { draft: { ...valid, skills: null }, validationError: "Invalid assessment: criteria and skills must be arrays" };
  assert.equal(assessmentRepairPath(legacy), "/skills");
});

test("root correction cannot silently alter an already retained criterion", async () => {
  const input = inputFor(); const valid = submission(input, false);
  const broken = { arguments: JSON.stringify(valid), criteria: valid.criteria }; let turns = 0;
  const result = await new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete(request) {
    turns++;
    if (turns === 1) return call("submit_assessment", broken);
    if (turns === 2) return call("submit_assessment", submission(input, true));
    assert.deepEqual(directive(request).draft, broken, "a rejected structural resubmission cannot replace the saved judgments");
    return call("submit_assessment", valid);
  } }).assess(input);
  assert.equal(turns, 3); assert.equal(result.approved, false);
});

test("a failed root correction cannot replace retained judgments with a string or another wrapper", async () => {
  const input = inputFor(); const valid = submission(input, false);
  const broken = { arguments: JSON.stringify(valid), criteria: valid.criteria }; let turns = 0;
  const result = await new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete(request) {
    if (++turns === 1) return call("submit_assessment", broken);
    if (turns === 2) return call("submit_assessment", JSON.stringify(submission(input, true)));
    assert.deepEqual(directive(request).draft, broken);
    return call("submit_assessment", valid);
  } }).assess(input);
  assert.equal(turns, 3); assert.equal(result.approved, false);
});

test("unchanged structural output stops early with the candidate still unapproved and its draft intact", async () => {
  const input = inputFor(); const broken = { arguments: JSON.stringify(submission(input)) };
  const events: RuntimeEvent[] = []; let turns = 0;
  await assert.rejects(new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete() {
    turns++; return call("submit_assessment", structuredClone(broken));
  } }).assess(input, undefined, async event => { events.push(event); }), (error: unknown) => {
    assert.ok(error instanceof AppError); assert.equal(error.code, "ASSESSMENT_ERROR");
    assert.equal(error.details?.repairStopped, true);
    assert.deepEqual((error.details?.assessmentRepair as any).draft, broken);
    return true;
  });
  assert.equal(turns, 2);
  assert.ok(events.some(e => e.type === "assessment.repair.stalled"));
});

test("local schema lookup traverses nullable objects and never grants an unknown patch path", () => {
  const schema: any = { name: "submit_assessment", inputSchema: { type: "object", properties: { failedBoundary: {
    anyOf: [{ type: "object", properties: { stepId: { type: "string", enum: ["answer"] } } }, { type: "null" }],
  } } } };
  const state = { draft: submission(inputFor()), validationError: "Invalid assessment: failedBoundary.stepId must match the assessed step" };
  const tool = assessmentRepairTool(state, schema)!;
  assert.deepEqual(tool.inputSchema.properties.path.enum, ["/failedBoundary/stepId"]);
  assert.match(tool.description, /answer/);
  assert.equal(assessmentRepairTool({ ...state, validationDetails: { field: "failedBoundary.invented" } }, schema), undefined);
  assert.equal(assessmentRepairDetails({ draft: { arguments: "{}" }, validationError: "old" })?.repairScope, "root");
});

test("a persisted legacy wrapper retries through RunService to formal delivery without repeating its source action", async () => {
  const root = await mkdtemp(join(tmpdir(), "assessment-root-retry-"));
  let database = new AppDatabase(join(root, "runtime.sqlite"));
  let runs: RunService | undefined; let queried = 0, executed = 0, assessments = 0, retrying = false;
  const options = () => ({ database, workspaceRoot: root, assessmentMode: retrying ? "auto_approve" as const : "model" as const,
    skills: new SkillService(database), plannerFactory: singleStepTestPlanner,
    tools: [{ name: "inspect", effect: "read" as const, description: "Observe an isolated sample", inputSchema: { type: "object" },
      parse: (value: unknown) => value, execute: async () => { queried++; return { value: 42, unknown: "Scope B is unverified" }; } }],
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, async complete(request: ModelInvocation): Promise<ModelResponse> {
      if (request.phase !== "assessment") {
        if (retrying) throw Error("Assessment retry must not execute business turns");
        return ++executed === 1 ? call("inspect", {}) : { content: "Observed value: 42. Scope B is unverified.", finishReason: "stop", toolCalls: [] };
      }
      assessments++;
      const step = context(request).step;
      const args = { ...submission({ ...inputFor(), step }), skills: [] };
      if (!retrying) return call("submit_assessment", { arguments: JSON.stringify(args) });
      assert.equal(directive(request).validationDetails.repairScope, "root");
      assert.ok(request.tools.some(t => t.name === "submit_assessment"));
      assert.equal(request.tools.some(t => t.name === "repair_assessment"), false);
      return call("submit_assessment", args);
    } }),
  });
  try {
    runs = new RunService(options());
    const run = await runs.execute("owner", "Inspect the sample and state its value and uncertainty");
    assert.equal(run.status, "running"); assert.equal(run.assessment?.label, "评估未完成");
    assert.equal(queried, 1); assert.equal(executed, 2); assert.equal(assessments, 2);
    const pending = (await new AssessmentCheckpoints(database).pending(run.id))!;
    const old = pending.checkpoint.repair!;
    const nested = JSON.parse((old.draft as any).arguments);
    // Old on-disk shape from f07c68a3, not a global migration or rewritten Run.
    await new AssessmentCheckpoints(database).save(run.id, { ...pending.checkpoint, repair: {
      draft: { ...old.draft as object, criteria: nested.criteria }, validationError: "Invalid assessment: criteria and skills must be arrays",
      validationDetails: { field: "criteria" },
    } });
    await runs.closeRunEvents(); await database.close();
    database = new AppDatabase(join(root, "runtime.sqlite")); retrying = true;
    runs = new RunService(options());
    const result = await runs.retryAssessment("owner", run.id);
    assert.equal(result.status, "completed"); assert.equal(result.assessment, undefined);
    assert.match(result.output!, /Scope B is unverified/);
    assert.equal(assessments, 3); assert.equal(queried, 1); assert.equal(executed, 2);
    assert.equal((await runtimePersistence(database).records.find("run_outcomes", { run_id: run.id })).length, 1);
  } finally { await runs?.closeRunEvents(); await database.close(); await rm(root, { recursive: true, force: true }); }
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const streaming of [false, true]) {
  test(`${Model.name} ${streaming ? "SSE" : "JSON"}: first assessment wire contains strict root schema and typed rows`, async t => {
    const input = inputFor(); const args = submission(input); let calls = 0;
    t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
      calls++;
      const wire = JSON.parse(String(init?.body));
      const tool = wire.tools.find((item: any) => (item.function?.name ?? item.name) === "submit_assessment");
      const fn = tool.function ?? tool;
      assert.equal(fn.strict, true); assert.equal(fn.parameters.additionalProperties, false);
      assert.equal(fn.parameters.properties.criteria.items.properties.satisfied.type, "boolean");
      assert.equal(fn.parameters.properties.arguments, undefined);
      fromJSONSchema(fn.parameters).parse(args);
      assert.match(JSON.stringify({ instructions: wire.instructions, messages: wire.messages, input: wire.input }), /agentloop.assessmentSubmissionContract/);
      const response = Model === ResponsesModel
        ? { id: "response", status: "completed", output: [{ type: "function_call", id: "item", call_id: "call", name: "submit_assessment", arguments: JSON.stringify(args) }] }
        : { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ id: "call", type: "function", function: { name: "submit_assessment", arguments: JSON.stringify(args) } }] } }] };
      if (!streaming && Model !== ResponsesModel) return Response.json(response);
      const event = Model === ResponsesModel ? { type: "response.completed", response }
        : { choices: [{ finish_reason: "tool_calls", delta: { tool_calls: [{ index: 0, id: "call", type: "function", function: { name: "submit_assessment", arguments: JSON.stringify(args) } }] } }] };
      return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const real = new Model({ baseUrl: "https://provider.example.test/v1", apiKey: "fixture", model: "arbitrary-reasoner", ...TEST_MODEL_LIMITS, maxAttempts: 1 });
    const adapter = streaming ? real : { limits: real.limits, complete: real.complete.bind(real) };
    const result = await new ModelStepAssessor(adapter).assess(input, undefined, streaming ? async () => undefined : undefined);
    assert.equal(calls, 1); assert.equal(result.approved, true);
  });
}
