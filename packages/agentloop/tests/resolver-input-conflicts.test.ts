import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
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

for (const scenario of ["reuse", "refresh", "invalid", "retired", "combine"]) test("19201acd: one input decision / " + scenario, async t => {
  const refresh = scenario === "refresh";
  const combine = scenario === "combine";
  const base = await mkdtemp(join(tmpdir(), "resolver-input-"));
  const workspaceRoot = join(base, "workspace");
  await mkdir(workspaceRoot);
  const database = new AppDatabase(":memory:");
  t.after(async () => { await database.close(); await rm(base, { recursive: true, force: true }); });
  const artifactArchiveStore = new FileRuntimeArchiveStore(join(base, "archive"));
  const { prior, conversationId } = await seedDirectory(database, workspaceRoot, artifactArchiveStore);
  const input = combine ? "结合上次的答复，把新附件转换为 html 文件" : refresh ? "用新附件更新数据，生成 html 文件" : "这个布局不好看，你用 html 格式来展现吧";
  const requests: ModelInvocation[] = [];
  const service = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot, artifactArchiveStore, skills: new SkillService(database),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      requests.push(request);
      const view = combine ? JSON.parse(request.runtimeContext!.content.split("\n")[1]) : undefined;
      const reply = view?.inputCandidates.find((r: any) => r.goal === "goal_candidate_2" && r.kind === "run_reply");
      if (combine) {
        assert.ok(reply?.id);
        const schema = request.tools[0].inputSchema as any;
        const ids = schema.properties.inputs.items.oneOf.flatMap((option: any) => option.properties.id.enum);
        assert.deepEqual(view.inputCandidates.map((entry: any) => entry.id).sort(), ids.sort());
      }
      const args = {
        mode: "execute", relation: "refine_prior", targetGoalCandidateId: "goal_candidate_2",
        effectiveGoal: input, taskIntent: { fileRequests: [{ purpose: "展示路线", requestQuote: input, format: "html", action: combine ? "transform" : "create" }] },
        evidenceStrategy: "none", requiredCapabilityReferences: [],
        inputs: combine ? [{ id: reply.id, quote: input }, { id }] : refresh ? [{ id }] : [{ id: "directory_candidate_1", quote: input }],
        ...(refresh ? { scopeChanges: [{ dimension: "refresh", sourceQuote: input }] } : {}),
      };
      if (requests.length === 2 && scenario === "retired") {
        const { diagnostics } = JSON.parse(request.runtimeContext!.promptSections!.sections.find(s => s.key === "resolver.correction")!.content);
        assert.deepEqual(diagnostics.map(d => d.pointer), ["/inputMode", "/targetArtifact"]);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix-retired", name: request.tools[0].name,
          arguments: { edits: diagnostics.map(({ pointer }) => ({ pointer, remove: true })) } }] };
      }
      if (requests.length === 2 && scenario === "invalid") {
        assert.equal(request.tools[0].name, "submit_conversation_turn_correction");
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fix", name: request.tools[0].name,
          arguments: { edits: [{ pointer: "/inputs", value: args.inputs }] } }] };
      }
      if (requests.length === 1 && scenario === "invalid") Object.assign(args.inputs[0], { resultCandidateId: "result_candidate_1" });
      if (requests.length === 1 && scenario === "retired") Object.assign(args, { inputMode: "refresh_sources", targetArtifact: { path: "自驾规划/" } });
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "input", name: request.tools[0].name, arguments: args }] };
    } }),
    compiledPlan: () => ({ plan: async task => {
      const turn = task.canonicalState.intent.turnResolution!;
      assert.equal(turn.targetRunId, prior.id);
      if (combine) {
        assert.ok(turn.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.length);
        assert.equal(turn.taskIntent.operation, "transform_artifact");
      }
      assert.equal(turn.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0]?.path, refresh || combine ? undefined : "自驾规划/");
      assert.deepEqual(turn.inputs.flatMap(i => i.kind === "upload" ? [i.id] : []), refresh || combine ? [id] : []);
      assert.equal(turn.evidenceStrategy, refresh || combine ? "source_grounded" : "none");
      assert.equal(turn.scopeChanges?.length ?? 0, refresh ? 1 : 0);
      assert.equal(turn.taskIntent.deliverables[0].format, "html");
      throw new AppError("PLANNING_ERROR", "verified input choice", 422);
    } }),
  });
  const { id } = await service.uploadSource("owner", { originalName: "routes.csv", content: Buffer.from("route,total\na,3\n") });
  await assert.rejects(service.executeConversation("owner", input, { conversationId, sourceIds: [id] }), /verified input choice/);
  assert.equal(requests.length, scenario === "invalid" || scenario === "retired" ? 2 : 1);
  assert.equal(requests[0].tools[0].name, "resolve_conversation_turn");
  if (scenario === "retired") assert.equal(requests[1].tools[0].name, "submit_conversation_turn_correction");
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
    assert.equal(schema.properties.inputMode, undefined);
    const choices = schema.properties.inputs.items.oneOf;
    assert.ok(choices.every((branch: any) => branch.additionalProperties === false && branch.required.join() === "id"));
    assert.ok(choices.some((branch: any) => branch.properties.scopes));
  }
});
