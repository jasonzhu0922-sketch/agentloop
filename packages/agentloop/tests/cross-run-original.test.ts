import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Document, Packer, Paragraph } from "docx";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { TEST_MODEL_LIMITS, conversationDecisionToolName } from "./runtime-test-helpers.ts";
import { previewProcessArtifactContent } from "../src/runtime/process-artifacts.ts";

const call = (name: string, args: unknown) => ({ content: "", finishReason: "tool_calls" as const,
  toolCalls: [{ name, id: randomUUID(), arguments: args }] });

for (const scenario of ["direct", "repair", "earlier_upload", "quoted_product", "reply", "unnecessary_upload", "empty_source", "long"] as const) test("cross-Run DOCX and reply identity: " + scenario, async t => {
  const root = await mkdtemp(join(tmpdir(), "docx-binding-"));
  const db = new AppDatabase(":memory:");
  const conversationId = randomUUID();
  const dir = join(root, "conversations", conversationId);
  const long = scenario === "long";
  const quoted = scenario === "quoted_product";
  const withUpload = scenario === "earlier_upload" || quoted;
  const longText = ["A".repeat(47_999) + "🌙", "Final 4196"];
  const doc = !long && process.env.AGENTLOOP_DOCX_FIXTURE ? await readFile(process.env.AGENTLOOP_DOCX_FIXTURE)
    : await Packer.toBuffer(new Document({ sections: [{ children: (long ? longText : ["Report", "Revenue 43165", "Methods", "Revenue 43165"]).map(text => new Paragraph(text)) }] }));
  const digest = createHash("sha256").update(doc).digest("hex");
  const summary = "Published: chapter overview 7821. See report.docx";
  let first = true, selections = 0, html = "", paragraphs: readonly string[] = [];
  const goal = "Create report.docx, a Word document";
  const next = long ? "Put the last paragraph of the previous report in an HTML file" : scenario === "reply" ? "Put your previous reply in an HTML file" : "Change the report layout to HTML, preserving all content. Deliver the file.";
  const runs = new RunService({ decisions: testDecisions, database: db, workspaceRoot: root, skills: new SkillService(db),
    assessmentMode: "auto_approve", stepCandidateControl: true, maxSteps: 6,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async req => {
      const context = req.runtimeContext?.content ?? "";
      if (req.runId.startsWith("conversation-turn:")) {
        if (first) return call(conversationDecisionToolName(req), conversationDecisionArguments(req, {
          mode: "execute", effectiveGoal: goal, evidenceStrategy: "none", requiredCapabilityReferences: [],
          inputs: [],
          taskIntent: { fileRequests: [{ targetId: "original", purpose: goal, requestQuote: goal, format: "docx" }] } }));
        const view = JSON.parse(context.split("\n")[1]);
        assert.equal(view.conversationWorkingSet.reusableArtifacts, undefined);
        if (withUpload) assert.equal(view.inputCandidates.filter((item: any) => item.kind === "earlier_upload").length, 1);
        const file = view.inputCandidates.find((item: any) => item.kind === "delivered_file" && item.name === "report.docx");
        const reply = view.inputCandidates.find((item: any) => item.kind === "run_reply" && item.goal === file.goal);
        assert.ok(reply);
        assert.equal(file?.version, digest);
        assert.ok(!Object.hasOwn(reply, "artifactPaths"));
        selections++;
        if (scenario === "unnecessary_upload" && selections === 1) return call("clarify_goal", {
          subject: "Original", question: "Upload the report", rationale: "Preview missing", responseFormat: { originalFiles: 1 } });
        if (selections === 2 && scenario !== "unnecessary_upload") {
          assert.ok(scenario === "repair" || withUpload || scenario === "empty_source");
          assert.ok(req.tools.some(item => item.name === "submit_conversation_turn_correction"));
          const edits = [{ pointer: "/inputs", value: [{ id: file.id }] }];
          if (scenario === "earlier_upload") {
            const schema = JSON.stringify(req.tools.find(item => item.name === "submit_conversation_turn_correction")!.inputSchema);
            assert.ok(schema.includes("/taskIntent/fileRequests/0") && schema.includes("/inputs"));
            assert.ok(!schema.includes("/taskIntent/fileRequests/0/action"));
            edits.push({ pointer: "/taskIntent/fileRequests/0", value: { targetId: "converted", purpose: next, requestQuote: next,
              kind: "html", format: "html", action: "transform" } });
          }
          return call("submit_conversation_turn_correction", { edits });
        }
        return call("resolve_conversation_turn", { mode: "execute", relation: "refine_prior", effectiveGoal: next,
          inputs: scenario === "empty_source" ? [] : quoted ? [{ id: "unissued", quote: next }]
            : [{ id: long || scenario === "direct" || scenario === "unnecessary_upload" ? file.id : reply.id }],
          evidenceStrategy: "none", requiredCapabilityReferences: [],
          taskIntent: {
            fileRequests: [scenario === "earlier_upload" ? { targetId: "converted", purpose: next, action: "transform", kind: "html" }
              : { targetId: "converted", format: "html", purpose: next, requestQuote: next, action: scenario === "reply" || quoted ? "create" : "transform" }] } });
      }
      if (req.tools[0]?.name === "select_methods") return call("select_methods",
        Object.fromEntries(Object.keys((req.tools[0].inputSchema as any).properties).map(key => [key, []])));
      const receipt = req.messages.findLast(m => m.role === "tool" && m.name === "register_artifacts");
      if (receipt) return call("submit_step_candidate", { output: first ? summary : "Converted to HTML",
        deliveries: [{ targetId: first ? "original" : "converted", artifactRefs: [JSON.parse(receipt.content).artifacts[0].artifactRef] }] });
      if (first) {
        await writeFile(join(dir, "report.docx"), doc);
        await writeFile(join(dir, "spec.json"), '{"text":"intermediate"}');
        return call("register_artifacts", { files: [{ path: "report.docx" }, { path: "spec.json" }] });
      }
      if (!html) {
        const execution = JSON.parse(context.split('<execution_context source="server">\n')[1].split("\n</execution_context>")[0]);
        let received: string[];
        if (scenario === "reply") {
          assert.equal(execution.priorArtifactInputs?.[0], undefined);
          assert.ok(context.includes(summary));
          received = [context.slice(context.indexOf(summary), context.indexOf(summary) + summary.length)];
        } else {
          const input = execution.priorArtifactInputs?.[0];
          assert.equal(input.sha256, digest);
          const reader = req.tools.find(tool => tool.name === "computer_read_file");
          assert.equal(JSON.stringify(reader?.inputSchema ?? {}).includes("originalTextOffset"), long);
          if (long) {
            assert.equal(input.truncated, true);
            assert.equal(input.nextRead.arguments.originalTextOffset, 47999);
            const read = req.messages.findLast(m => m.role === "tool" && m.name === "computer_read_file");
            if (!read) return call(input.nextRead.name, input.nextRead.arguments);
            const page = JSON.parse(read.content);
            assert.equal(page.nextRead, null);
            assert.equal(page.sha256, digest);
            assert.equal(page.truncated, true);
            assert.equal(input.content + page.content, longText.join("\n"));
            received = [page.content.split("\n").at(-1)];
          } else {
          assert.equal(input.truncated, false);
          received = input.content.split("\n");
          assert.deepEqual(received, paragraphs);
          }
        }
        html = "<html><body>" + received.map(p => "<p>" + p.replaceAll("&", "&amp;").replaceAll("<", "&lt;") + "</p>").join("") + "</body></html>";
        return call("computer_write_file", { path: "converted.html", content: html, deliveryTargetId: "converted" });
      }
      return call("register_artifacts", { files: [{ path: "converted.html" }] });
    } }),
  });
  t.after(async () => { await runs.closeRunEvents(); await db.close(); await rm(root, { recursive: true, force: true }); });
  await runs.ensureConversation("owner", conversationId, goal);
  const unrelated = withUpload
    ? await runs.uploadSource("owner", { originalName: "earlier.txt", content: Buffer.from("unrelated") }) : undefined;
  const original = await runs.executeConversation("owner", goal, {
    conversationId, allowDangerousTools: true, ...(unrelated && { sourceIds: [unrelated.id] }),
  });
  const file = (await runs.processArtifacts("owner", original.id)).find(item => item.role === "final")!;
  const preview = previewProcessArtifactContent(file, doc);
  assert.ok(preview.kind === "docx" && preview.paragraphs.length > 1);
  paragraphs = preview.paragraphs;
  await writeFile(join(dir, "report.docx"), "changed after publication");
  first = false;
  const run = await runs.executeConversation("owner", next, { conversationId, allowDangerousTools: true });
  const events = await runs.events("owner", run.id);
  assert.equal(run.status, "completed");
  assert.equal(selections, long || scenario === "direct" || scenario === "reply" ? 1 : 2);
  assert.ok(!events.some(e => e.type === "run.waiting_user"));
  const prepared = events.find(e => e.type === "execution.input.prepared")?.data;
  if (scenario === "reply") assert.equal(prepared, undefined);
  else {
    assert.equal(prepared?.producerRunId, original.id);
    assert.equal(prepared?.sha256, digest);
    assert.equal(prepared?.truncated, long);
  }
  const selected = events.find(e => e.type === "conversation.turn.resolved")!.data;
  assert.equal(selected.inputs.some(i => i.kind === "result"), scenario === "reply");
  if (quoted) assert.equal((selected.taskIntent as any).deliverables[0].action, "create");
  if (scenario !== "reply") assert.equal((selected.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0] as any).sha256, digest);
  const output = (await runs.processArtifacts("owner", run.id)).find(item => item.role === "final")!;
  assert.equal((await runs.readProcessArtifact("owner", run.id, output.id)).content.toString(), html);
});

