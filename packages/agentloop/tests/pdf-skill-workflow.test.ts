import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import type { ModelInvocation, ModelResponse } from "../src/runtime/contracts.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { TEST_MODEL_LIMITS, conversationDecisionToolName } from "./runtime-test-helpers.ts";

const pdfRoot = resolve(import.meta.dirname, "../../agentloop-skills/skills/pdf");
const call = (name: string, args: unknown): ModelResponse => ({ content: "", finishReason: "tool_calls",
  toolCalls: [{ id: crypto.randomUUID(), name, arguments: args }] });

function stageField(request: ModelInvocation, key: string): any {
  const texts = [request.runtimeContext?.content, ...request.runtimeContext?.promptSections?.sections.map(s => s.content) ?? []];
  for (const text of texts) {
    if (!text?.includes(`"${key}"`)) continue;
    try { return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1))[key]; } catch { /* Other typed sections. */ }
  }
  throw new Error(`Fixture cannot locate ${key} in typed stage view`);
}

// The model is scripted; commands, pinned inputs, registration, publication and
// downloads use real Runtime implementations. This measures the supported path,
// not a real model's first-choice behavior or business latency.
test("PDF Skill uses pinned inputs directly and reaches registered downloadable split/merge files", async t => {
  const root = await mkdtemp(join(tmpdir(), "pdf-skill-runtime-"));
  let database = new AppDatabase(join(root, "runtime.sqlite"));
  let skills = new SkillService(database, { skillPackageRoots: [pdfRoot] });
  await skills.refreshSkillDirectory();
  const [pdf] = await skills.resolveForConversation("owner");
  assert.ok(pdf);
  let mode: "seed" | "split" | "merge" | "upload_split" = "seed";
  let inputs: { path: string; sha256: string }[] = [];
  let uploadedId: string | undefined;
  const goals = { upload_split: "把上传的 PDF 按页数平均拆成两个文件", seed: "生成用于测试的十四页 PDF", split: "把 source.pdf 按页数平均拆成两个 PDF 文件", merge: "按 part1.pdf、part2.pdf 顺序合并为一个新 PDF" };
  let executions = 0;
  const service = () => new RunService({ database, skills, workspaceRoot: root,
    decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
    allowDirectWorkspaceCommands: true, assessmentMode: "auto_approve", stepCandidateControl: true, maxSteps: 5,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) {
        const candidates = stageField(request, "inputCandidates") as { id: string; path?: string }[];
        return call(conversationDecisionToolName(request), conversationDecisionArguments(request, { mode: "execute", relation: "new_goal", effectiveGoal: goals[mode],
          inputs: mode === "upload_split" ? [{ id: uploadedId }] : inputs.map(input => ({ id: candidates.find(c => c.path === input.path)!.id })), evidenceStrategy: "none",
          taskIntent: { fileRequests: [{ targetId: mode, purpose: goals[mode], format: "pdf", ...(mode === "split" || mode === "upload_split" ? { expectedArtifactCount: 2 } : {}) }] } }));
      }
      if (request.tools.some(tool => tool.name === "select_methods")) return call("select_methods", { skillIds: [pdf.id], capabilityIds: [] });
      executions++;
      const materialized = request.messages.findLast(m => m.role === "tool" && m.name === "materialize_source_file");
      if (mode === "upload_split" && !materialized) return call("materialize_source_file", {});
      if (mode === "upload_split") {
        const source = JSON.parse(materialized!.content.split("\n")[0]!).evidenceReceipt.sourceRefs[0];
        assert.equal(typeof source.sha256, "string", JSON.stringify(source));
        inputs = [{ path: source.path, sha256: source.sha256 }];
      }
      const previous = request.messages.findLast(m => m.role === "tool" && m.name === "computer_run_command");
      if (!previous) {
        if (mode !== "seed" && mode !== "upload_split") {
          const prepared = stageField(request, "priorArtifactInputs") as { path: string; sha256: string }[];
          assert.deepEqual(prepared.map(p => [p.path, p.sha256]), inputs.map(p => [p.path, p.sha256]));
        }
        const outputPaths = mode === "seed" ? ["source.pdf"] : mode === "split" ? ["part1.pdf", "part2.pdf"] : mode === "upload_split" ? ["uploaded-part1.pdf", "uploaded-part2.pdf"] : ["merged.pdf"];
        const args = mode === "seed" ? ["-c", "from pypdf import PdfWriter; w=PdfWriter(); [w.add_blank_page(width=400+i,height=600+i) for i in range(14)]; w.write('source.pdf')"]
          : mode === "split" || mode === "upload_split" ? ["scripts/transform_pages.py", "split", "--input", "@workspace/" + inputs[0]!.path,
            "--sha256", inputs[0]!.sha256, "--outputs", ...outputPaths.map(p => "@workspace/" + p)]
          : ["scripts/transform_pages.py", "merge", "--inputs", ...inputs.map(p => "@workspace/" + p.path),
            "--sha256", ...inputs.map(p => p.sha256), "--output", "@workspace/merged.pdf"];
        return call("computer_run_command", { command: "python3", args, cwd: mode === "seed" ? "." : "@skills/pdf",
          outputBindings: outputPaths.map((path, i) => ({ targetId: mode === "split" || mode === "upload_split" ? `${mode}.${i + 1}` : mode, path })) });
      }
      const result = JSON.parse(previous.content.split("\n")[0]!);
      assert.equal(result.exitCode, 0, result.stderr);
      const registration = request.messages.findLast(m => m.role === "tool" && m.name === "register_artifacts");
      assert.ok(registration, "Runtime must register successful version-bound outputs before candidate submission");
      return call("submit_step_candidate", { output: goals[mode] + "，已登记并可下载。" });
    } }),
  });
  let runs = service();
  t.after(async () => { await runs.closeRunEvents(); await database.close(); await rm(root, { recursive: true, force: true }); });
  const execute = async (goal: string, conversationId?: string, sourceIds: string[] = []) => {
    try { return await runs.executeConversation("owner", goal, { allowDangerousTools: true, conversationId, sourceIds }); }
    catch (error: any) {
      const events = await runs.events("owner", error.details.runId);
      throw new Error(JSON.stringify(events.filter(e => /failed|rejected|diagnostic/.test(e.type)).slice(-5)), { cause: error });
    }
  };
  const seed = await execute(goals.seed);
  assert.equal(seed.status, "completed");
  const seedFiles = (await runs.processArtifacts("owner", seed.id)).filter(a => a.registration);
  inputs = seedFiles.map(a => ({ path: a.path, sha256: a.sha256! }));
  const reports: object[] = [];
  for (const operation of ["split", "merge", "upload_split"] as const) {
    mode = operation; executions = 0;
    if (operation === "upload_split") {
      // Arrange a text/image-capable upload fixture outside the measured Run.
      const uploadPath = join(root, "upload-fixture.pdf");
      await promisify(execFile)("python3", ["-B", "-c",
        "import runpy,sys; from pathlib import Path; runpy.run_path(sys.argv[1])['fixture'](Path(sys.argv[2]),14)",
        resolve(pdfRoot, "../../tests/pdf_page_transform_test.py"), uploadPath]);
      const content = await readFile(uploadPath);
      const source = await runs.uploadSource("owner", { originalName: "uploaded.pdf", mimeType: "application/pdf", content });
      uploadedId = source.id;
    }
    const started = performance.now();
    const run = await execute(goals[mode], operation === "upload_split" ? undefined : seed.conversationId, uploadedId ? [uploadedId] : []);
    const elapsedMs = performance.now() - started;
    const events = await runs.events("owner", run.id);
    assert.equal(run.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
    const tools = events.filter(e => e.type === "tool.planned");
    assert.deepEqual(tools.map(e => e.data.toolName), ["load_skill", ...(operation === "upload_split" ? ["materialize_source_file"] : []), "computer_run_command", "register_artifacts"]);
    assert.equal(executions, operation === "upload_split" ? 3 : 2);
    assert.equal(events.filter(e => e.type === "terminal.delivery_committed").length, 1);
    const file = events.find(e => e.type === "tool.completed" && e.data.toolName === "computer_run_command")!;
    const receipt = JSON.parse(JSON.parse(String(file.data.result)).stdout);
    assert.deepEqual(receipt.outputs.map((o: any) => o.pages), operation === "merge" ? [14] : [7, 7]);
    const artifacts = (await runs.processArtifacts("owner", run.id)).filter(a => a.registration);
    assert.equal(artifacts.length, operation === "merge" ? 1 : 2);
    for (const artifact of artifacts) {
      const bytes = (await runs.readProcessArtifact("owner", run.id, artifact.id)).content;
      assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
      assert.equal(bytes.length, artifact.bytes);
      await assert.rejects(() => runs.readProcessArtifact("different-owner", run.id, artifact.id));
    }
    inputs = artifacts.sort((a, b) => a.path.localeCompare(b.path)).map(a => ({ path: a.path, sha256: a.sha256! }));
    // Reopen the real persistent owner before the next consumer and re-read the
    // immutable registration snapshot independently of the live workspace.
    await runs.closeRunEvents(); await database.close();
    database = new AppDatabase(join(root, "runtime.sqlite"));
    skills = new SkillService(database, { skillPackageRoots: [pdfRoot] });
    await skills.refreshSkillDirectory();
    runs = service();
    for (const artifact of artifacts) assert.equal((await runs.readProcessArtifact("owner", run.id, artifact.id)).content.length, artifact.bytes);
    reports.push({ operation, toolCalls: tools.length, modelCalls: events.filter(e => e.type === "model.request.started").length,
      executionModelCalls: executions, elapsedMs: Number(elapsedMs.toFixed(3)), outputPages: receipt.outputs.map((o: any) => o.pages) });
  }
  if (process.env.PDF_WORKFLOW_REPORT) await writeFile(process.env.PDF_WORKFLOW_REPORT, JSON.stringify(reports, null, 2));
});

for (const failure of ["input_missing", "dependency_missing"] as const) test(`PDF ${failure} remains a failed command without registration or completion`, async t => {
  const root = await mkdtemp(join(tmpdir(), "pdf-skill-failure-"));
  const database = new AppDatabase(":memory:");
  const skills = new SkillService(database, { skillPackageRoots: [pdfRoot] });
  await skills.refreshSkillDirectory();
  const [pdf] = await skills.resolveForConversation("owner");
  assert.ok(pdf);
  const runs = new RunService({ database, skills, workspaceRoot: root,
    decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, allowDirectWorkspaceCommands: true,
    assessmentMode: "auto_approve", stepCandidateControl: true, maxSteps: 2,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runId.startsWith("conversation-turn:")) return call(conversationDecisionToolName(request), conversationDecisionArguments(request, {
        mode: "execute", effectiveGoal: "把 PDF 平均拆为两个文件", inputs: [], taskIntent: { fileRequests: [{ targetId: "parts", purpose: "把 PDF 平均拆为两个文件", format: "pdf", expectedArtifactCount: 2 }] }, evidenceStrategy: "none" }));
      if (request.tools.some(tool => tool.name === "select_methods")) return call("select_methods", { skillIds: [pdf.id], capabilityIds: [] });
      if (!request.messages.some(m => m.role === "tool" && m.name === "computer_run_command")) return call("computer_run_command", {
        command: "python3", cwd: "@skills/pdf", args: [...(failure === "dependency_missing" ? ["-S"] : []),
          "scripts/transform_pages.py", "split", "--input", "@workspace/missing.pdf", "--sha256", "0".repeat(64),
          "--outputs", "@workspace/part1.pdf", "@workspace/part2.pdf"],
        outputBindings: [1, 2].map(i => ({ targetId: `parts.${i}`, path: `part${i}.pdf` })),
      });
      return call("submit_step_candidate", { output: "输入或依赖不可用，未能交付 PDF。" });
    } }),
  });
  t.after(async () => { await runs.closeRunEvents(); await database.close(); await rm(root, { recursive: true, force: true }); });
  const started = performance.now();
  let runId: string | undefined;
  try {
    const run = await runs.executeConversation("owner", "把 PDF 平均拆为两个文件", { allowDangerousTools: true });
    runId = run.id;
    assert.notEqual(run.status, "completed");
  } catch (error: any) { runId = error.details?.runId; }
  assert.ok(runId);
  const events = await runs.events("owner", runId);
  const commands = events.filter(e => e.type === "tool.completed" && e.data.toolName === "computer_run_command");
  assert.equal(commands.length, 1, JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
  const result = JSON.parse(String(commands[0]!.data.result));
  assert.notEqual(result.exitCode, 0);
  assert.equal(JSON.parse(result.stderr.split("\n").filter(Boolean).at(-1)).code, failure);
  assert.equal(result.stdout, "");
  assert.equal(events.some(e => e.type === "tool.planned" && e.data.toolName === "register_artifacts"), false);
  assert.equal(events.some(e => e.type === "terminal.delivery_committed"), false);
  assert.equal((await runs.processArtifacts("owner", runId)).filter(a => a.registration).length, 0);
  assert.ok(events.some(e => e.type.includes("candidate") && /rejected|incomplete/.test(e.type)), "missing files must fail the existing candidate gate");
  if (process.env.PDF_WORKFLOW_REPORT) {
    await writeFile(process.env.PDF_WORKFLOW_REPORT + `.${failure}.json`, JSON.stringify({ failure,
      toolCalls: events.filter(e => e.type === "tool.planned").length,
      modelCalls: events.filter(e => e.type === "model.request.started").length,
      processingCalls: commands.length, elapsedMs: Number((performance.now() - started).toFixed(3)),
      registeredFiles: 0, terminalDelivery: false }) + "\n");
  }
});
