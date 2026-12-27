import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { ConversationHistoryDiscovery } from "../src/runtime/conversation-history-discovery.ts";
import { decideRunInput } from "../src/runtime/run-input-decision.ts";
import { bindHistory, historyChoices } from "../src/runtime/resolver-history.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import type { ConversationWorkingSet } from "../src/planning/contracts.ts";

const empty: ConversationWorkingSet = { schema: "conversation.workset/v1", conversationId: "c", runCount: 0, planCursors: [],
  failedBoundaries: [], reusableArtifacts: [], recommendedCapabilities: { skillIds: [], capabilityIds: [] } };
const backend = { conversationId: "c", runId: "active", runIds: [], workset: empty, load: async () => undefined,
  read: async () => undefined, assertScope: async () => {}, updated: async () => {} };

test("issued directory pages cover late files without crossing scope, links or versions", async t => {
  const root = await mkdtemp(join(tmpdir(), "directory-paging-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const d of ["nested", ".hidden", "node_modules"]) await mkdir(join(root, d));
  await symlink(join(root, ".hidden"), join(root, "alias"));
  for (let i = 0; i < 2001; i += 50) await Promise.all(Array.from({ length: Math.min(50, 2001 - i) },
    (_, j) => writeFile(join(root, "nested", String(i + j).padStart(4, "0")), "old")));
  const workspace = new ComputerExecutor(root, { fileRevisionScope: "active" });
  let revoked = false;
  const discovery = new ConversationHistoryDiscovery({ ...backend, workspace, assertScope: async () => {
    if (revoked) throw Error("revoked");
  } });
  const top = (await discovery.read({ view: "workspace" })).data;
  const duplicate = (await discovery.read({ view: "workspace", directory: "." })).data;
  assert.equal(duplicate.alreadyCovered, true);
  assert.equal(duplicate.entries, undefined);
  assert.equal((discovery.tool()!.inputSchema as any).oneOf[0].properties.directory.const, "nested");
  assert.deepEqual(top.entries, [{ name: "nested", type: "directory" }]);
  for (const directory of ["alias", "../", ".hidden", "node_modules"]) await assert.rejects(discovery.read({ view: "workspace", directory }));
  const first = (await discovery.read({ view: "workspace", directory: "nested" })).data;
  const next = first.nextRead as { cursor: string };
  await assert.rejects(new ComputerExecutor(root, { fileRevisionScope: "other" }).directoryPage("nested", next.cursor));
  await assert.rejects(workspace.directoryPage(".", next.cursor));
  let page = first;
  while (page.nextRead) page = (await discovery.read(page.nextRead)).data;
  assert.equal(page.offset, 2000);
  assert.equal(page.complete, true);
  assert.equal(discovery.tool(), undefined);
  assert.equal(historyChoices(discovery.workset).workspace.size, 2001);
  const id = (page.entries as any[])[0].id;
  const selected = await discovery.bindFile(id);
  assert.equal(selected.path, "nested/2000");
  const reopened = new ConversationHistoryDiscovery({ ...backend, workspace, workset: { ...discovery.workset,
    workspaceSourceCandidates: [{ path: selected.path, fileCandidateId: id, sha256: selected.sha256, contentCoverage: "complete" }] } });
  await writeFile(join(root, selected.path), "new");
  await assert.rejects(reopened.bindFile(id), /changed/);
  await writeFile(join(root, "nested", "earlier"), "");
  await assert.rejects(discovery.read(next), /expired/);
  await assert.rejects(discovery.bindFile("file_candidate_5000"));
  revoked = true;
  await assert.rejects(discovery.bindFile(id), /revoked/);
});

test("an earlier goal lists all formal files and registered directories, including gaps before a late page", async () => {
  const files = Array.from({ length: 35 }, (_, i) => ({ runId: "old", path: "r-" + i, name: "r-" + i,
    sha256: String(i).padStart(64, "0"), bytes: 2, sourceTool: "register_artifacts", mimeType: "text/plain", reusable: true, deliveryRole: "final" as const }));
  const all = { ...empty, runCount: 1, goalCandidateRunIds: ["old"], reusableArtifacts: files, artifactCounts: { old: 35 },
    directoryCounts: { old: 1 }, artifactDirectories: [{ runId: "old", path: "docs", directoryVersion: "version1", fileCount: 35 }] };
  const discovery = new ConversationHistoryDiscovery({ ...backend, runIds: ["old"], load: async () => all,
    workset: { ...all, reusableArtifacts: files.slice(-24), artifactDirectories: [] } });
  const initial = historyChoices(discovery.workset).files.get("artifact_candidate_1");
  let page = (await discovery.read({ view: "artifacts", goalCandidateId: "goal_candidate_1", artifactOffset: 34 })).data;
  assert.ok(page.nextRead);
  while (page.nextRead) page = (await discovery.read(page.nextRead)).data;
  assert.equal(page.complete, true);
  assert.equal(historyChoices(discovery.workset).files.size, 36);
  assert.equal(historyChoices(discovery.workset).files.get("artifact_candidate_1")?.path, initial?.path);
  assert.equal(bindHistory(discovery.workset, "refine_prior", undefined, [], [], [], [], () => ({ targets: [], fileTargets: [] })).inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file").length, 0);
});

test("a conversation with no earlier Run can select a current file without inventing a producer", async t => {
  const root = await mkdtemp(join(tmpdir(), "workspace-only-"));
  const database = new AppDatabase(":memory:");
  const conversationId = randomUUID();
  const dir = join(root, "conversations", conversationId);
  const goal = "Read my draft and tell me the total";
  const call = (name: string, args: any) => ({ content: "", finishReason: "tool_calls" as const, toolCalls: [{ name, id: randomUUID(), arguments: args }] });
  let received = false;
  const service = new RunService({ decisions: testDecisions, database, workspaceRoot: root, skills: new SkillService(database), assessmentMode: "auto_approve",
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async req => {
      if (req.runId.startsWith("conversation-turn:")) {
        const page = req.messages.findLast(m => m.role === "tool" && m.name === "read_conversation_history");
        if (!page) return call("read_conversation_history", { view: "workspace" });
        const id = JSON.parse(page.content).entries.find((e: any) => e.name === "draft.txt").id;
        return call("resolve_conversation_turn", { mode: "execute", relation: "new_goal", effectiveGoal: goal,
          evidenceStrategy: "none", inputs: [{ id }], requiredCapabilityReferences: [], taskIntent: { operation: "analysis", fileRequests: [] } });
      }
      if (req.tools[0]?.name === "select_methods") return call("select_methods",
        Object.fromEntries(Object.keys((req.tools[0].inputSchema as any).properties).map(key => [key, []])));
      received = req.runtimeContext?.content.includes("total 39610") === true;
      return { content: "39610", finishReason: "stop", toolCalls: [] };
    } }) });
  t.after(async () => { await service.closeRunEvents(); await database.close(); await rm(root, { recursive: true, force: true }); });
  await service.ensureConversation("owner", conversationId, goal);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "draft.txt"), "total 39610");
  const run = await service.executeConversation("owner", goal, { conversationId, allowDangerousTools: true });
  const events = await service.events("owner", run.id);
  const resolution = events.find(e => e.type === "conversation.turn.resolved")?.data;
  assert.equal(resolution?.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0].kind, "workspace_file", JSON.stringify(events.filter(e => e.type.endsWith("rejected")).slice(-1)).slice(0, 500));
  assert.equal(resolution?.targetRunId, undefined);
  assert.equal(resolution?.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.length, 1);
  assert.equal((resolution?.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0] as any).bytes, 11);
  assert.equal(received, true);
  assert.equal(run.status, "completed");
});
test("steering a workspace selection rechecks the issued identity, grant and version", async t => {
  const root = await mkdtemp(join(tmpdir(), "workspace-revision-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "draft.txt"), "first");
  const workspace = new ComputerExecutor(root, { fileRevisionScope: "active" });
  const file = await workspace.inspectFile("draft.txt");
  const workset: ConversationWorkingSet = { ...empty, workspaceSourceCandidates: [
    { fileCandidateId: "candidate", path: file.path, sha256: file.sha256, contentCoverage: "metadata_only" }] };
  let revoked = false;
  const discovery = new ConversationHistoryDiscovery({ ...backend, workspace, workset,
    assertScope: async () => { if (revoked) throw Error("revoked"); } });
  const choose = () => decideRunInput({ decisions: testDecisions, workset, discovery, evidence: {},
    message: { id: "m", runId: "active", requestId: "msg", text: "Review the draft instead", status: "processing",
      seq: 1, createdAt: 1, updatedAt: 1 },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => ({
      content: "", finishReason: "tool_calls", toolCalls: [{ id: "choice", name: request.tools[0].name,
        arguments: { kind: "amend", explanation: "Review the draft", goalChange: { outcome: "Review the draft", clauseIds: ["u1"] },
          userConstraints: [], taskIntent: { fileRequests: [] }, inputs: [{ id: "candidate" }] } }] }) } });
  assert.deepEqual((await choose()).selection?.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file"),
    [{ kind: "workspace_file", path: "draft.txt", sha256: file.sha256, bytes: file.bytes }]);
  revoked = true;
  await assert.rejects(choose(), /revoked/);
  revoked = false;
  await writeFile(join(root, "draft.txt"), "different");
  await assert.rejects(choose(), /changed before binding/);
});
