import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AppDatabase } from "@zhujun/agentloop";
import { AgentRegistry } from "../src/platform/registry.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { IsolatedArtifactCatalog } from "../src/router/artifacts/isolated-artifact-catalog.ts";
import { RouterService } from "../src/router/service/router-service.ts";
import type { RuntimeArtifact } from "../src/shared/contracts.ts";

test("registered artifacts archive through bound transport and remain readable after Host retirement", async () => {
  const root = await mkdtemp(join(tmpdir(), "platform-artifact-")); const db = new AppDatabase(":memory:"); const registry = new AgentRegistry(db); const store = new ControlPlaneStore(db); await store.ready();
  let online = true, reads = 0;
  const content = Buffer.from("<html><body>Synthetic registered report</body></html>");
  const artifact: RuntimeArtifact = { id: "artifact", runId: "run", name: "report.html", path: "private/report.html", bytes: content.length, mimeType: "text/html", role: "final", sourceTool: "register_artifacts", previewable: true,
    sha256: createHash("sha256").update(content).digest("hex"), registration: { status: "registered", versionId: "version", sourceRunId: "run", registeredAt: 1 } };
  const endpoint = () => ({ dispatch: async () => ({ remoteRunId: "run" }), artifacts: async () => { if (!online) throw Error("host retired"); return [artifact]; }, readArtifact: async () => { reads++; return { artifact, content }; } });
  const catalog = new IsolatedArtifactCatalog({ root, registry, store, endpoint });
  const router = new RouterService({ store, endpointFactory: endpoint, artifactsCatalog: catalog });
  try {
    await store.seedRuntimes([{ id: "host", endpoint: "http://private-host", capabilities: [], profile: "general", maxConcurrentRuns: 1, activeRunCount: 0, status: "ready" }]);
    await store.heartbeat({ runtimeId: "host", status: "ready", activeRunCount: 0, queuedRunCount: 0, observedAt: Date.now() });
    const a = await router.submit({ tenantId: "tenant", ownerUserId: "user", conversationId: "c", clientMessageId: "m", input: "synthetic" });
    // Fixture a new-protocol binding without sharing a Kernel workspace with Router.
    await db.prepare("INSERT INTO mr_platform_assignment_bindings(assignment_id,binding_json,endpoint) VALUES(?,?,?)").run(a.id, JSON.stringify({ agentId: "synthetic", releaseId: "r1", storageDomainId: "domain", runtimeId: "host", protocolVersion: 2 }), "http://private-host");
    assert.equal((await router.artifacts(a.id))?.artifacts.length, 1); assert.equal(reads, 1);
    await store.observeRun(a.id, { remoteRunId: "run", status: "completed" });
    const committed = { ...artifact, verification: { file: "verified", result: "accepted", delivery: "committed",
      targetIds: ["report"], limitations: [] } } as const;
    await catalog.capture({ assignmentId: a.id, tenantId: "tenant", ownerUserId: "user", conversationId: "c",
      remoteRunId: "run", artifacts: [committed] });
    online = false;
    assert.equal((await router.artifacts(a.id))?.artifacts[0].verification?.delivery, "committed");
    assert.equal((await router.artifacts(a.id))?.artifacts[0].registration?.versionId, "version");
    assert.deepEqual((await router.readArtifact(a.id, artifact.id))?.content, content);
    assert.ok(await router.previewArtifact(a.id, artifact.id)); assert.equal(reads, 1);
  } finally { await db.close(); await rm(root, { recursive: true, force: true }); }
});
