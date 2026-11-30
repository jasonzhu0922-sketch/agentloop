import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { AppDatabase } from "@zhujun/agentloop";
import { IdentityService } from "../src/router/identity/service.ts";
import { ConversationDeleteConflictError } from "../src/router/persistence/control-plane-store.ts";
import { ConversationDispatchInProgressError, ConversationRuntimeBindingError } from "../src/router/ports/control-plane-contracts.ts";
import type { SubmitConversationTask } from "../src/shared/contracts.ts";
import { SharedWorkspaceArtifactCatalog } from "../src/router/artifacts/shared-workspace-artifact-catalog.ts";
import { createRouterHttpServer } from "../src/router/api/router-api.ts";


test("identity registration hashes credentials, normalizes email, and revokes bearer sessions", async () => {
  const database = new AppDatabase(":memory:");
  const identity = new IdentityService(database);
  try {
    const session = await identity.register("  USER@example.test ", "a-long-password-123");
    assert.equal(session.principal.email, "user@example.test");
    assert.equal((await identity.authenticate(`Bearer ${session.token}`)).userId, session.principal.userId);
    await assert.rejects(identity.login("user@example.test", "incorrect-password"), /Invalid email or password/);
    await identity.revoke(`Bearer ${session.token}`);
    await assert.rejects(identity.authenticate(`Bearer ${session.token}`), /invalid or expired/i);
  } finally {
    await database.close();
  }
});

test("Web removes a left-list conversation only after its owning persistent data planes acknowledge deletion", async () => {
  const app = await readFile(new URL("../web/client/app.js", import.meta.url), "utf8");
  assert.match(app, /async function deleteConversation\(conversationId\)/);
  assert.match(app, /deletingConversationIds\.add\(conversationId\)/);
  assert.match(app, /const recoveryOnly = conversation\.historySource === "browser_recovery"/);
  assert.match(app, /已从本机恢复缓存移除；原 Router 数据库中的历史未被删除/);
  assert.match(app, /routerClient\.request\(`\/v1\/conversations\/\$\{encodeURIComponent\(conversationId\)\}`, \{ method: "DELETE"/);
  assert.match(app, /signal: AbortSignal\.timeout\(10_000\)/, "a stalled Router/proxy must release the delete button");
  assert.match(app, /await Promise\.all\(deletions\);\n    conversationState\.sessions = conversationState\.sessions\.filter\(\(item\) => item\.id !== conversationId\);/);
});





test("Router artifact catalog reads a verified shared-workspace artifact without the original Host", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-artifact-catalog-"));
  const database = new AppDatabase(":memory:");
  try {
    // Simulate the catalog schema created by the first implementation, before
    // artifact identity was correctly scoped to its Assignment.
    await database.exec(`
      CREATE TABLE mr_artifacts (
        id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL, tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL, remote_run_id TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL,
        byte_size INTEGER NOT NULL, mime_type TEXT NOT NULL, role TEXT NOT NULL, source_tool TEXT NOT NULL,
        previewable INTEGER NOT NULL, sha256 TEXT NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE(assignment_id, id)
      );
      CREATE INDEX mr_artifacts_assignment_idx ON mr_artifacts(assignment_id, created_at);
    `);
    const conversationRoot = join(root, "conversations", "conversation-1");
    await mkdir(conversationRoot, { recursive: true });
    await writeFile(join(conversationRoot, "report.md"), "# Durable report\n");
    const secondConversationRoot = join(root, "conversations", "conversation-2");
    await mkdir(secondConversationRoot, { recursive: true });
    await writeFile(join(secondConversationRoot, "report.md"), "# Separate report\n");
    const catalog = new SharedWorkspaceArtifactCatalog(database, root);
    await catalog.capture({
      assignmentId: "assignment-1", tenantId: "tenant-1", ownerUserId: "user-1", conversationId: "conversation-1", remoteRunId: "run-1",
      artifacts: [{ id: "artifact-1", runId: "run-1", path: "report.md", name: "report.md", bytes: 17, mimeType: "text/markdown", role: "final", sourceTool: "computer_write_file", previewable: true,
        verification: { file: "verified", result: "unverified", delivery: "uncommitted", targetIds: ["report"], limitations: ["Content not yet inspected"] } }],
    });
    await catalog.capture({
      assignmentId: "assignment-2", tenantId: "tenant-2", ownerUserId: "user-2", conversationId: "conversation-2", remoteRunId: "run-2",
      artifacts: [{ id: "artifact-1", runId: "run-2", path: "report.md", name: "report.md", bytes: 18, mimeType: "text/markdown", role: "final", sourceTool: "computer_write_file", previewable: true }],
    });
    const read = await catalog.read("assignment-1", "artifact-1");
    assert.equal(Buffer.from(read?.content ?? []).toString("utf8"), "# Durable report\n");
    assert.equal((await catalog.list("assignment-1"))[0]?.sha256.length, 64);
    const reopened = new SharedWorkspaceArtifactCatalog(database, root);
    assert.deepEqual((await reopened.list("assignment-1"))[0]?.verification, {
      file: "verified", result: "unverified", delivery: "uncommitted", targetIds: ["report"], limitations: ["Content not yet inspected"],
    });
    assert.equal(Buffer.from((await catalog.read("assignment-2", "artifact-1"))?.content ?? []).toString("utf8"), "# Separate report\n");
    await writeFile(join(conversationRoot, "report.md"), "tampered content\n");
    await assert.rejects(catalog.read("assignment-1", "artifact-1"), /artifact_(unavailable|integrity_mismatch)/);
  } finally {
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
});
