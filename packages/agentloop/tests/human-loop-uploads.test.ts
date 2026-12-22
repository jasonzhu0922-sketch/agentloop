import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { createHumanLoopTool } from "../src/tools/human-loop-tool.ts";
import { parsePlanningInput, PLANNING_INPUT_TOOL } from "../src/planning/planning-input.ts";
import { TEST_MODEL_LIMITS, singleStepTestPlanner, approvingTestAssessor } from "./runtime-test-helpers.ts";

const requirement = { kind: "input", title: "Provide a file", prompt: "Upload the additional source.", rationale: "The source is missing.", evidenceRefs: [],
  responseSchema: { type: "form", fields: [{ id: "files", label: "Source", valueType: "source_files", required: true, fileCount: 1 }] },
  resume: { mode: "continue_step" } };

test("planning and execution expose and normalize the same upload schema while preserving legacy references", () => {
  const tool = createHumanLoopTool();
  const fields = (schema: any) => schema.properties.responseSchema.oneOf.find((variant: any) => variant.properties.type.enum[0] === "form").properties.fields;
  assert.deepEqual(fields(tool.inputSchema), fields(PLANNING_INPUT_TOOL.inputSchema));
  assert.equal(fields(tool.inputSchema).items.properties.valueType.enum.filter((value: string) => value === "source_files").length, 1);
  const parsed = tool.parse(requirement);
  assert.deepEqual(parsed.responseSchema, parsePlanningInput({ ...requirement, reason: "missing_input" }).requirement.responseSchema);
  assert.deepEqual((parsed.responseSchema as any).fields[0], { id: "files", label: "Source", valueType: "source_files", required: true, minFiles: 1, maxFiles: 1 });
  for (const fileCount of [0, 21, 1.5]) assert.throws(() => tool.parse({ ...requirement, responseSchema: { type: "form", fields: [{ ...requirement.responseSchema.fields[0], fileCount }] } }), /fileCount/);
  const legacy = { ...requirement, responseSchema: { type: "form", fields: [{ id: "path", label: "Path", valueType: "file_ref", required: true }] } };
  assert.deepEqual(tool.parse(legacy), legacy);
});

for (const reopen of [false, true]) test(`execution HIL binds and reads supplements alongside a constrained source; reopened=${reopen}`, async t => {
  const root = await mkdtemp(join(tmpdir(), "hil-upload-"));
  const path = join(root, "runtime.sqlite");
  let database = new AppDatabase(path);
  t.after(async () => { await database.close(); await rm(root, { recursive: true, force: true }); });
  let sourceId = "", calls = 0, initialId = "";
  const create = () => withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, skills: new SkillService(database), workspaceRoot: root,
    compiledPlan: () => ({ plan: async task => {
      const plan = await singleStepTestPlanner().plan(task);
      return { ...plan, steps: plan.steps.map(step => ({ ...step, sourceConstraint: { requiredUploadedSourceIds: [initialId] } })) };
    } }), assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async input => {
      if (++calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "ask", name: "request_human_loop", arguments: requirement }] };
      if (calls === 2) {
        assert.match(input.runtimeContext?.content ?? "", new RegExp(sourceId));
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "read_source", arguments: { sourceId, chunkIndex: 0 } }] };
      }
      assert.match(JSON.stringify(input.messages), /supplement value 73/);
      return { content: "The supplied value is 73.", finishReason: "stop", toolCalls: [] };
    } }), maxSteps: 4 });
  let runs = create();
  t.after(() => runs.closeRunEvents());
  await runs.ensureConversation("owner", "conversation", "Read the supplement");
  initialId = (await runs.uploadSource("owner", { originalName: "initial.txt", content: Buffer.from("Initial source") })).id;
  const run = await runs.execute("owner", "Read the supplement", { conversationId: "conversation", sourceIds: [initialId] });
  const request = await runs.currentHumanLoop("owner", run.id); assert.ok(request);
  if (reopen) {
    await runs.closeRunEvents(); await database.close();
    database = new AppDatabase(path); runs = create();
    assert.equal((await runs.currentHumanLoop("owner", run.id))?.id, request.id);
  }
  const upload = (owner: string, text: string, conversationId?: string) => runs.uploadSource(owner, { originalName: "supplement.txt", content: Buffer.from(text), conversationId });
  sourceId = (await upload("owner", "supplement value 73")).id;
  const foreign = await upload("other", "private");
  await runs.ensureConversation("owner", "another-conversation", "Other work");
  const elsewhere = await upload("owner", "private", "another-conversation");
  for (const value of [{ files: [] }, { files: [foreign.id] }, { files: [elsewhere.id] }]) {
    await assert.rejects(runs.respondHumanLoop("owner", run.id, request.id, value, request.revision));
    assert.equal((await runs.currentHumanLoop("owner", run.id))?.status, "open");
    assert.equal((await runs.get("owner", run.id)).sources?.length, 1);
  }
  await assert.rejects(runs.respondHumanLoop("owner", run.id, request.id, { files: [sourceId] }, 99));
  assert.equal((await runs.get("owner", run.id)).sources?.length, 1);
  await runs.respondHumanLoop("owner", run.id, request.id, { files: [sourceId] }, request.revision);
  for (let attempt = 0; attempt < 200 && (await runs.get("owner", run.id)).status === "running"; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  const completed = await runs.get("owner", run.id), events = await runs.events("owner", run.id);
  assert.equal(completed.status, "completed", JSON.stringify(events.filter(event => /failed|rejected/.test(event.type))));
  assert.equal(completed.sources?.length, 2);
  assert.ok(events.some(event => event.type === "tool.completed" && event.data.toolName === "read_source"));
  assert.equal(events.filter(event => event.type === "human_loop.answered").length, 1);
});
