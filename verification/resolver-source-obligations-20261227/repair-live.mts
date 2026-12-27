import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { LlmProviderRegistry } from "../../packages/agentloop/src/runtime/provider-registry.ts";
import { createDefaultResolver } from "../../packages/agentloop-resolver-default/src/index.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportPdf } from "../../packages/agentloop/tests/fixtures/turn-uploads.ts";
import { AppDatabase } from "../../packages/agentloop/src/storage/database.ts";
import { RunService } from "../../packages/agentloop/src/runtime/run-service.ts";
import { SkillService } from "../../packages/agentloop/src/skills/skill-service.ts";
import { CanonicalRunStateRepository } from "../../packages/agentloop/src/runtime/canonical-run-state-repository.ts";
import { PlanRepository } from "../../packages/agentloop/src/planning/plan-repository.ts";
import { testDecisions } from "../../packages/agentloop/tests/fixtures/in-memory-decisions.ts";
import { conversationDecisionArguments, conversationDecisionToolName, TEST_MODEL_LIMITS } from "../../packages/agentloop/tests/runtime-test-helpers.ts";
import type { ModelResponse } from "../../packages/agentloop/src/runtime/contracts.ts";

const call = (name: string, arguments_: unknown): ModelResponse => ({ content: "", finishReason: "tool_calls",
  toolCalls: [{ id: crypto.randomUUID(), name, arguments: arguments_ }] });
const pointers = ["/inputs/0/scopes/0", "/inputs/1/scopes/0"];
const environment = { ...parseEnv(await readFile("apps/agentloop-multi-runtime/.env", "utf8")), ...process.env };
const configurationResponse = await fetch("http://127.0.0.1:8788/v1/internal/model-configuration", {
 method:"POST", headers:{authorization:"Bearer "+environment.RUNTIME_DISPATCH_TOKEN,"content-type":"application/json"},
 body:JSON.stringify({runtimeId:"general-01"}), redirect:"error",signal:AbortSignal.timeout(10000),
});
if(!configurationResponse.ok)throw Error("Configured model catalog unavailable");
const catalog = await configurationResponse.json();
const registry = LlmProviderRegistry.fromConfigObject(catalog.configuration,catalog.credentials);
const liveAdapter = registry.create(process.argv[2] ?? "model-74da0574");
const results = [];

// Inject only the initial mistaken obligation. The real owning Resolver decides
// the correction; actual sources, writing, registration and delivery use Runtime.
for (const mode of ["withdraw", "retain"] as const)
await (async () => {
  const cleanups: Array<() => Promise<void>> = [];
  const t = { after: (cleanup: () => Promise<void>) => cleanups.push(cleanup) };
  try {
  const root = await mkdtemp(join(tmpdir(), "upload-obligation-"));
  const database = new AppDatabase(join(root, "runtime.db"));
  const text = mode === "retain" ? "把两个文件合并为一个 PDF 文件，并通读全部文字核对内容。" : "把两个文件合并为一个 PDF 文件。";
  const canonical = new CanonicalRunStateRepository(database);
  let ids: string[] = [], reviews = 0, actions = 0, requested = false, written = false, materialized = false, revoked = false;
  let originalTargets: unknown, originalIntent: unknown;
  const runs = new RunService({ database, workspaceRoot: root, skills: new SkillService(database), decisions: { ...testDecisions, resolver: createDefaultResolver() },
    assessmentMode: "auto_approve", stepCandidateControl: true, maxSteps: 10,
    toolExecutionPlugins: [{ id: "live-grant", version: "1", evaluate: input => {
      if (input.tool.name === "request_work_transition" && revoked)
        return { decision: "deny", code: "REVOKED", reason: "Current grant was withdrawn" };
      return { decision: "allow" };
    } }],
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.tools.some(t => t.name === "resolve_input_conflict")) {
        reviews++;
        assert.equal(request.tools.length, 1);
        assert.doesNotMatch(JSON.stringify(request.tools), /taskIntent|effectiveGoal|sourceId/);
        assert.match(request.runtimeContext!.content, /agentloop.userAuthority/);
        assert.match(request.runtimeContext!.content, /materialize_source_file/);
        assert.match(request.runtimeContext!.content, /merged.pdf/);
        const active = (await database.prepare("SELECT id FROM runs WHERE status = 'running'").get())!;
        if (false) {
          const state = await canonical.get(String(active.id));
          await canonical.commit({ expectedRevision: state.revision, state: { ...state, revision: state.revision + 1 }, reason: "test_concurrent_update" });
        }
        revoked = false;
        return liveAdapter.complete(request);
      }
      if (request.runId.startsWith("conversation-turn:")) return call(conversationDecisionToolName(request),
        conversationDecisionArguments(request, {
          mode: "execute", effectiveGoal: text, inputs: ids.map(id => ({ id, scopes: [{ kind: "all_text", quote: text }] })),
          taskIntent: { fileRequests: [{ purpose: "合并文件", requestQuote: text, format: "txt" }] }, evidenceStrategy: "none",
        }));
      if (request.tools.some(t => t.name === "select_methods")) return call("select_methods", {});
      if (request.runtimeContext?.content.includes("<runtime_failure_report>"))
        return { content: "合并文件已保存。当前要求的内容核对还没有可靠依据。", finishReason: "stop", toolCalls: [] };
      actions++;
      if (!materialized) {
        materialized = true;
        return { content: "", finishReason: "tool_calls", toolCalls: ids.map(sourceId =>
          ({ id: crypto.randomUUID(), name: "materialize_source_file", arguments: { sourceId } })) };
      }
      if (!written) {
        written = true;
        const receipts = (await runs.events("owner", request.runId)).filter(e => e.type === "tool.completed" && e.data.toolName === "materialize_source_file").map(e => JSON.parse(e.data.result as string));
        const inputs = ids.map(sourceId => receipts.find(receipt => receipt.sourceId === sourceId)!);
        const program = "import json,pathlib,hashlib;from pypdf import PdfReader,PdfWriter;" +
          "inputs=" + JSON.stringify(inputs.map(i => ({path:i.path,sha256:i.sha256}))) + ";" +
          "root=pathlib.Path.cwd();writer=PdfWriter();pages=[];" +
          "\nfor item in inputs:\n p=root/item['path'];assert hashlib.sha256(p.read_bytes()).hexdigest()==item['sha256'];reader=PdfReader(p);pages.append(len(reader.pages));writer.append(reader)\n" +
          "writer.write(root/'merged.pdf');assert len(PdfReader(root/'merged.pdf').pages)==sum(pages);" +
          "print(json.dumps({'operation':'copy_pages_in_order','sourceVersions':inputs,'inputPages':pages,'outputPages':sum(pages),'reopened':True,'textExtraction':False}))";
        return call("computer_run_command", { command: "python3", args: ["-c", program], outputBindings: [{targetId:"output-1",path:"merged.pdf"}] });
      }
      const active = (await database.prepare("SELECT id FROM runs WHERE status = 'running'").get())!;
      const events = await runs.events("owner", String(active.id));
      if (events.some(e => e.type === "candidate.rejected") && !requested) {
        requested = true;
        const state = await canonical.get(String(active.id));
        originalTargets = Object.keys(state.targets);
        originalIntent = state.intent.turnResolution!.taskIntent;
        assert.match(request.runtimeContext!.content, /\/inputs\/0\/scopes\/0/);
        return call("request_work_transition", { kind: "report_semantic_conflict", pointers,
          reason: "The request concerns whole files; reading extracted prose is an extra obligation. Review both declarations together." });
      }
      if (mode === "retain" && requested)
        assert.doesNotMatch(JSON.stringify(request.tools), /"pointers"/, "the same retained interpretations cannot be repeatedly reviewed");
      const receipt = request.messages.findLast(m => m.role === "tool" && m.name === "register_artifacts");
      assert.ok(receipt, "registration must survive the correction without replay");
      const artifactRef = JSON.parse(receipt.content).artifacts[0].artifactRef;
      return call("submit_step_candidate", { output: "合并文件已保存。", deliveries: [{ targetId: "output-1", artifactRefs: [artifactRef] }] });
    } }),
  });
  t.after(async () => { await runs.closeRunEvents(); await database.close(); await rm(root, { recursive: true, force: true }); });
  ids = await Promise.all(["alpha", "beta"].map(async content => (await runs.uploadSource("owner",
    { originalName: content + ".pdf", content: reportPdf() })).id));
  const started = await runs.startConversation("owner", text, { sourceIds: ids, allowDangerousTools: true });
  await runs.whenRunIdle(started.id);
  const run = await runs.get("owner", started.id), events = await runs.events("owner", started.id);
  const diagnostics = JSON.stringify(events.filter(e => /failed|rejected/.test(e.type)));
  await writeFile(new URL("./repair-live-last-diagnostics.json", import.meta.url), JSON.stringify({mode,
    decisions:events.filter(e => e.type === "conversation.input.retained" || e.type === "work.transition.applied").map(e=>({type:e.type,data:e.data})),
    status:run.status},null,2));
  assert.equal(reviews, 1, diagnostics);
  assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "computer_run_command").length, 1, diagnostics);
  assert.equal(events.filter(e => e.type === "tool.completed" && e.data.toolName === "register_artifacts").length, 1, diagnostics);
  const state = await canonical.get(started.id);
  assert.equal(state.intent.userInput, text);
  assert.equal(state.intent.amendments?.length ?? 0, 0);
  assert.deepEqual(state.intent.turnResolution!.taskIntent, originalIntent);
  assert.deepEqual(Object.keys(state.targets), originalTargets);
  assert.deepEqual(state.intent.turnResolution!.inputs.flatMap(i => i.kind === "upload" ? [i.id] : []), ids);
  assert.equal(run.status, mode === "withdraw" ? "completed" : "failed", diagnostics);
  assert.equal(events.filter(e => e.type === "work.transition.applied").length, mode === "withdraw" ? 1 : 0, diagnostics);
  const obligations = state.intent.turnResolution!.inputs.flatMap(i => i.kind === "upload" ? i.scopes ?? [] : []);
  assert.equal(obligations.length, mode === "withdraw" ? 0 : 2);
  if (mode === "withdraw") {
    assert.equal(events.filter(e => e.type === "conversation.turn.attempt_started").length, 2);
    const carried = events.find(e => e.type === "recovery.work_products_carried");
    assert.ok(carried?.data.toolEvidence.some((e: any) => e.toolName === "computer_run_command"), diagnostics);
    assert.equal(events.filter(e => e.type === "terminal.delivery_committed").length, 1, diagnostics);
    const [artifact] = (await runs.processArtifacts("owner", started.id)).filter(a => a.role === "final");
    assert.ok(artifact, diagnostics);
    assert.ok((await runs.readProcessArtifact("owner", started.id, artifact.id)).content.subarray(0,5).toString().startsWith("%PDF-"));
    const plan = (await new PlanRepository(database).listByRun(started.id))[0]!;
    assert.equal(plan.version, 2);
    assert.equal(state.targets["output-1"].status, "accepted");
  }
  const summary = { mode, realResolverCalls: reviews, runStatus: run.status,
    sourceObligations: obligations.length, writes: events.filter(e => e.type === "tool.completed" && e.data.toolName === "computer_run_command").length,
    registrations: events.filter(e => e.type === "tool.completed" && e.data.toolName === "register_artifacts").length };
  results.push(summary); console.log(JSON.stringify(summary));
  await writeFile(new URL("./repair-live.json", import.meta.url), JSON.stringify({modelKey:process.argv[2] ?? "model-74da0574", initialObligationsInjected:true, results},null,2));
  } finally { for (const cleanup of cleanups.reverse()) await cleanup(); }
})();
