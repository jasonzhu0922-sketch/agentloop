import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { FileRuntimeArchiveStore } from "../src/storage/runtime-record-maintenance.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppError } from "../src/shared/errors.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { seedDirectory } from "./fixtures/registered-directory.ts";

for (const scenario of ["reuse", "refresh", "invalid", "retired"]) test("19201acd: one input decision / " + scenario, async t => {
  const refresh = scenario === "refresh";
  const base = await mkdtemp(join(tmpdir(), "resolver-input-"));
  const workspaceRoot = join(base, "workspace");
  await mkdir(workspaceRoot);
  const database = new AppDatabase(":memory:");
  t.after(async () => { await database.close(); await rm(base, { recursive: true, force: true }); });
  const artifactArchiveStore = new FileRuntimeArchiveStore(join(base, "archive"));
  const { prior, conversationId } = await seedDirectory(database, workspaceRoot, artifactArchiveStore);
  const input = refresh ? "用新附件更新数据，生成 html 文件" : "这个布局不好看，你用 html 格式来展现吧";
  const requests: ModelInvocation[] = [];
  const service = new RunService({ database, workspaceRoot, artifactArchiveStore, skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      requests.push(request);
      const args = {
        mode: "execute", relation: "refine_prior", targetGoalCandidateId: "goal_candidate_2",
        effectiveGoal: input, taskIntent: { operation: "create_artifact", deliverables: [{ purpose: "展示路线", format: "html" }] },
        evidenceStrategy: refresh ? "source_grounded" : "none", requiredCapabilityReferences: [],
        inputMode: refresh ? "refresh_sources" : { path: "自驾规划/" },
        uploadIds: refresh ? [id] : [], priorInputQuote: input,
        ...(refresh ? { scopeChanges: [{ dimension: "refresh", sourceQuote: input }] } : {}),
      };
      if (requests.length === 2 && scenario === "invalid") {
        assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix", name: request.tools[0].name,
          arguments: { edits: [{ pointer: "/inputMode", value: args.inputMode }] } }] };
      }
      if (requests.length === 1 && scenario === "invalid") Object.assign(args.inputMode, { resultCandidateId: "result_candidate_1" });
      if (requests.length === 1 && scenario === "retired") Object.assign(args, { inputMode: "refresh_sources", targetArtifact: { path: "自驾规划/" } });
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "input", name: request.tools[0].name, arguments: args }] };
    } }),
    plannerFactory: () => ({ plan: async task => {
      const turn = task.canonicalState.intent.turnResolution!;
      assert.equal(turn.targetRunId, prior.id);
      assert.equal(turn.inputMode, refresh ? "refresh_sources" : "prior_artifact");
      assert.equal(turn.targetArtifact?.path, refresh ? undefined : "自驾规划/");
      assert.deepEqual(turn.requiredUploadedSourceIds, refresh ? [id] : []);
      assert.equal(turn.evidenceStrategy, refresh ? "source_grounded" : "none");
      assert.equal(turn.scopeChanges?.length ?? 0, refresh ? 1 : 0);
      assert.equal(turn.taskIntent.deliverables[0].format, "html");
      throw new AppError("PLANNING_ERROR", "verified input choice", 422);
    } }),
  });
  const { id } = await service.uploadSource("owner", { originalName: "routes.csv", content: Buffer.from("route,total\na,3\n") });
  await assert.rejects(service.executeConversation("owner", input, { conversationId, sourceIds: [id] }), /verified input choice/);
  assert.equal(requests.length, scenario === "invalid" || scenario === "retired" ? 2 : 1);
  assert.equal(requests[0].tools[0].name, "resolve_conversation_turn");
  if (scenario === "retired") assert.equal(requests[1].tools[0].name, "resolve_conversation_turn");
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(String(url).includes("responses") ? { status: "completed", output_text: "ok" }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
  });
  for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
    const adapter = new Model({ baseUrl: "https://fixture.example.test/v1", apiKey: "test", model: "test", ...TEST_MODEL_LIMITS, maxAttempts: 1 });
    await adapter.complete({ ...requests[0], promptLayout: "history-prefix-v1" });
    const tool = bodies.at(-1).tools[0];
    const schema = (tool.function ?? tool).parameters;
    assert.equal(schema.properties.targetArtifact, undefined);
    assert.equal(schema.properties.resultCandidateId, undefined);
    const choices = schema.properties.inputMode.oneOf;
    assert.deepEqual(choices.flatMap((branch: any) => branch.enum ?? []), ["none", "refresh_sources"]);
    const objects = choices.filter((branch: any) => branch.type === "object");
    assert.deepEqual(objects.map((branch: any) => branch.required), [["path"], ["resultCandidateId"]]);
    assert.ok(objects.every((branch: any) => branch.additionalProperties === false && Object.keys(branch.properties).length === 1));
  }
});
