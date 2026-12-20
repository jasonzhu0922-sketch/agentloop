import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, realpath } from "node:fs/promises";
import { join, extname } from "node:path";
import { previewProcessArtifact } from "@zhujun/agentloop";
import { AgentRegistry } from "../../platform/registry.ts";
import { canonicalJson, PlatformError } from "../../platform/contracts.ts";
import type { ControlPlaneRepository, RouterArtifactCatalog, StoredAssignment } from "../ports/control-plane-contracts.ts";
import type { RuntimeArtifact, RuntimeControlPort } from "../../shared/contracts.ts";

interface Snapshot { assignmentId: string; artifact: RuntimeArtifact; object: string }
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
/** Router archive receives verified bytes over the original bound Host API; no Agent workspace mount. */
export class IsolatedArtifactCatalog implements RouterArtifactCatalog {
  private readonly registry: AgentRegistry;
  private readonly store: ControlPlaneRepository;
  private readonly root: string;
  private readonly endpoint: (assignment: StoredAssignment) => RuntimeControlPort;
  private readonly legacy?: RouterArtifactCatalog;
  constructor(input: { registry: AgentRegistry; store: ControlPlaneRepository; root: string; endpoint(assignment: StoredAssignment): RuntimeControlPort; legacy?: RouterArtifactCatalog }) {
    this.registry = input.registry; this.store = input.store; this.root = input.root; this.endpoint = input.endpoint; this.legacy = input.legacy;
  }
  async capture(input: Parameters<RouterArtifactCatalog["capture"]>[0]): Promise<readonly RuntimeArtifact[]> {
    const assignment = await this.store.assignment(input.assignmentId);
    if (!assignment?.binding) return await this.legacy?.capture(input) ?? input.artifacts;
    const endpoint = this.endpoint(assignment); const captured: RuntimeArtifact[] = [];
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    for (const artifact of input.artifacts) {
      if (artifact.runId !== assignment.remoteRunId || artifact.registration?.status !== "registered" || !artifact.sha256) continue;
      const key = digest(canonicalJson([assignment.id, artifact.id, artifact.registration.versionId]));
      const existing = await this.registry.get<Snapshot>("artifact-snapshot", key);
      if (existing) {
        if (existing.artifact.sha256 !== artifact.sha256) throw new PlatformError("registered_version_changed");
        // Registration may have been captured before the terminal decision.
        const updated = artifact.verification?.delivery && !existing.artifact.verification?.delivery
          ? { ...existing.artifact, role: artifact.role, verification: artifact.verification } : existing.artifact;
        if (updated !== existing.artifact) await this.registry.put("artifact-snapshot", key, { ...existing, artifact: updated });
        captured.push(updated);
        continue;
      }
      const result = await endpoint.readArtifact?.(assignment.remoteRunId, artifact.id);
      if (!result || result.artifact.registration?.versionId !== artifact.registration.versionId || result.content.byteLength !== artifact.bytes || digest(result.content) !== artifact.sha256) throw new PlatformError("artifact_snapshot_mismatch");
      const extension = /^\.[a-z0-9]{1,10}$/i.test(extname(artifact.name)) ? extname(artifact.name) : ".bin";
      const object = `${artifact.sha256}${extension}`; const path = join(this.root, object);
      try { await writeFile(path, result.content, { flag: "wx", mode: 0o600 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; if (digest(await readFile(path)) !== artifact.sha256) throw new PlatformError("artifact_object_corrupt"); }
      await this.registry.put("artifact-snapshot", key, { assignmentId: assignment.id, artifact, object } satisfies Snapshot, true);
      captured.push(artifact);
    }
    return captured;
  }
  private async snapshots(assignmentId: string): Promise<Snapshot[]> {
    // Index lives in the existing SQL control store. No cross-Agent Kernel query.
    return (await this.registry.list<Snapshot>("artifact-snapshot")).filter(row => row.assignmentId === assignmentId);
  }
  async list(assignmentId: string): Promise<readonly RuntimeArtifact[]> {
    const assignment = await this.store.assignment(assignmentId);
    if (!assignment?.binding) return await this.legacy?.list(assignmentId) ?? [];
    const byId = new Map<string, RuntimeArtifact>();
    for (const row of (await this.snapshots(assignmentId)).sort((a, b) => (a.artifact.registration?.registeredAt ?? 0) - (b.artifact.registration?.registeredAt ?? 0))) byId.set(row.artifact.id, row.artifact);
    return [...byId.values()].sort((a, b) => Number(b.role === "final") - Number(a.role === "final"));
  }
  async read(assignmentId: string, artifactId: string) {
    const assignment = await this.store.assignment(assignmentId);
    if (!assignment?.binding) return this.legacy?.read(assignmentId, artifactId);
    const artifact = (await this.list(assignmentId)).find(item => item.id === artifactId); if (!artifact) return undefined;
    const snapshot = (await this.snapshots(assignmentId)).find(row => row.artifact.id === artifactId && row.artifact.registration?.versionId === artifact.registration?.versionId)!;
    if (!/^[a-f0-9]{64}\.[a-z0-9]{1,10}$/i.test(snapshot.object)) throw new PlatformError("invalid_artifact_object");
    const path = join(await realpath(this.root), snapshot.object); if (await realpath(path) !== path) throw new PlatformError("artifact_symlink_denied");
    const content = await readFile(path); if (digest(content) !== artifact.sha256) throw new PlatformError("artifact_object_corrupt");
    return { artifact, content };
  }
  async preview(assignmentId: string, artifactId: string) {
    const assignment = await this.store.assignment(assignmentId);
    if (!assignment?.binding) return this.legacy?.preview(assignmentId, artifactId);
    const result = await this.read(assignmentId, artifactId); if (!result) return undefined;
    const snapshot = (await this.snapshots(assignmentId)).find(row => row.artifact.id === artifactId && row.artifact.registration?.versionId === result.artifact.registration?.versionId)!;
    return previewProcessArtifact({ artifact: { ...result.artifact, path: snapshot.object }, workspaceRoot: this.root });
  }
}
