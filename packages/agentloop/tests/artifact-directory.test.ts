import { userRequestQuote } from "./runtime-test-helpers.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import JSZip from "jszip";
import { AppDatabase } from "../src/storage/database.ts";
import { FileRuntimeArchiveStore } from "../src/storage/runtime-record-maintenance.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { ArtifactRegistrationService } from "../src/runtime/artifact-registration.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { resolveTaskIntent } from "../src/runtime/conversation-task-intent.ts";
import { artifactMatchesExpectedTarget } from "../src/runtime/tool-progress-policy.ts";
import { registeredDirectories } from "../src/runtime/artifact-directory.ts";
import { verifyZipDelivery } from "../src/acceptance/zip-delivery.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor } from "./runtime-test-helpers.ts";
import { seedDirectory, paths, goal } from "./fixtures/registered-directory.ts";

test("file encoding determines a physical family without weakening specialized checks", () => {
  for (const [format, kind] of [["zip", "generic_file"], ["epub", "generic_file"], ["xlsx", "spreadsheet"], ["pdf", "document"], ["py", "code"]]) {
    const result = resolveTaskIntent({ fileRequests: [{ format, purpose: goal }] }, "execute", goal);
    assert.equal(result.intent?.deliverables[0]?.kind, kind);
    assert.equal(artifactMatchesExpectedTarget({ path: "a." + format }, kind, format), true);
  }
  assert.equal(artifactMatchesExpectedTarget({ path: "a.xlsx" }, "generic_file", "xlsx"), false);
  assert.equal(artifactMatchesExpectedTarget({ path: "a.txt" }, "generic_file", "zip"), false);
  for (const kind of ["code", "document"]) {
    const result = resolveTaskIntent({ fileRequests: [{ kind, format: "zip", purpose: goal }] }, "execute", goal);
    assert.equal(result.intent?.deliverables[0]?.kind, "generic_file");
    assert.equal(result.intent?.deliverables[0]?.format, "zip");
  }
});

async function archive(items = paths, change = false) {
  const zip = new JSZip();
  for (const path of items) zip.file(path, path + (change ? " changed" : " fixture"));
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

test("6ccb7915 repairs independent fields together and delivers the exact six registered files", async t => {
  const base = await mkdtemp(join(tmpdir(), "directory-delivery-"));
  const workspaceRoot = join(base, "workspace");
  await mkdir(workspaceRoot);
  const database = new AppDatabase(join(base, "state.db"));
  t.after(async () => { await database.close(); await rm(base, { recursive: true, force: true }); });
  const artifactArchiveStore = new FileRuntimeArchiveStore(join(base, "archive"));
  const { root, prior, conversationId, files } = await seedDirectory(database, workspaceRoot, artifactArchiveStore);
  const group = registeredDirectories(prior.id, files).find(item => item.reference.path === "自驾规划/")!;
  assert.equal(group.members.length, 6);
  assert.deepEqual(registeredDirectories(prior.id, [...files].reverse()).find(item => item.reference.path === "自驾规划/"), group);
  assert.equal(registeredDirectories(prior.id, [...files, { ...files[0], sha256: "0".repeat(64) }]).some(item => item.reference.path === "自驾规划/"), false);
  for (const bad of [Buffer.from("fake"), await archive(paths.slice(1)), await archive([...paths, "extra"]), await archive(paths, true)])
    assert.throws(() => verifyZipDelivery(bad, group.members));
  const bytes = await archive();
  const corrupt = Buffer.from(bytes);
  corrupt[14] ^= 1;
  assert.throws(() => verifyZipDelivery(corrupt, group.members));
  const duplicate = new JSZip().file("a.txt","one").file("b.txt","two");
  const duplicated = (await duplicate.generateAsync({ type: "nodebuffer" })).toString("latin1").replaceAll("b.txt","a.txt");
  assert.throws(() => verifyZipDelivery(Buffer.from(duplicated,"latin1")), /duplicate/);
  let attempts = 0, verified = 0, executed = false;
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot, artifactArchiveStore, skills: new SkillService(database),
    stepCandidateControl: true, assessmentMode: "advisory",
    compiledPlan: () => ({ plan: async task => {
      assert.equal(task.canonicalState.intent.turnResolution?.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0]?.directoryVersion, group.reference.directoryVersion);
      assert.equal(task.canonicalState.intent.turnResolution?.targetRunId, prior.id);
      assert.equal(task.canonicalState.intent.turnResolution?.relation, "refine_prior");
      return { goal, selectedSkillIds: [], steps: [{ id: "pack", objective: goal, dependencies: [], skillIds: [], targetIds: ["output-1"],
        requiredCapabilities: ["workspace_artifact_write"], successCriteria: [{ id: "all", description: goal, source: "task", verification: "model_judged" }] }] };
    } }),
    assessorFactory: () => ({ assess: async input => {
      verified = input.verifiedArchives?.[0]?.matchedRegisteredFiles ?? 0;
      return approvingTestAssessor().assess(input);
    } }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      const call = (name: string, args: object) => ({ content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: name, name, arguments: args }] });
      if (request.runId.startsWith("conversation-turn:")) {
        if (++attempts === 1) return call("resolve_conversation_turn", { relation: "refine_prior", mode: "execute",
          effectiveGoal: "将已有自驾规划 Skill 目录打包为 zip 供下载", evidenceStrategy: "none", requiredCapabilityReferences: [],
          taskIntent: {}, scopeChanges: [{ dimension: "definition", sourceQuote: goal }] });
        const schema = JSON.stringify(request.tools.find(tool => tool.name === "submit_conversation_turn_correction")?.inputSchema);
        for (const path of ["/taskIntent/fileRequests", "/targetGoalCandidateId", "/inputs", "directory_candidate_1"]) assert.ok(schema.includes(path), path);
        return call("submit_conversation_turn_correction", { edits: [
          { pointer: "/taskIntent/fileRequests", value: [{ format: "zip", purpose: goal, requestQuote: userRequestQuote(request) }] },
          { pointer: "/inputs", value: [{ id: "directory_candidate_1" }] },
        ] });
      }
      if (!executed) {
        executed = true;
        assert.match(request.runtimeContext!.content, /registeredFiles/);
        // Keep the wrong earlier snapshot readable for inspection. The same
        // name must resolve to the approved bytes in the delivery list.
        await writeFile(join(root, "自驾规划.zip"), await archive(paths.slice(1)));
        await new ArtifactRegistrationService(database, artifactArchiveStore).register({ owner: "owner", runId: request.runId,
          workspaceRoot: root, files: [{ path: "自驾规划.zip" }] });
        await writeFile(join(root, "自驾规划.zip"), bytes);
        return call("register_artifacts", { files: [{ path: "自驾规划.zip" }] });
      }
      const receipt = request.messages.find(m => m.role === "tool" && m.name === "register_artifacts")!;
      return call("submit_step_candidate", { output: "已打包", deliveries: [{ targetId: "output-1", artifactRefs: [JSON.parse(receipt.content).artifacts[0].artifactRef] }] });
    } }), maxSteps: 4 });
  const run = await runs.executeConversation("owner", goal, { conversationId, allowDangerousTools: true });
  assert.equal(run.status, "completed");
  assert.equal(attempts, 2);
  assert.equal(verified, 6);
  const [file, old] = await runs.processArtifacts("owner", run.id);
  assert.equal(old.verification?.delivery, "uncommitted");
  assert.notEqual(old.sha256, file.sha256);
  await assert.rejects(runs.readProcessArtifact("other", run.id, file.id));
  assert.equal(file.verification?.delivery, "committed");
  assert.equal(file.mimeType, "application/zip");
  assert.deepEqual((await runs.readProcessArtifact("owner", run.id, file.id)).content, bytes);
});
