import { registeredArtifactRef, type AssessmentRegisteredArtifact } from "./artifact-reference.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { AppError, badRequest, conflict, forbidden, notFound } from "../shared/errors.ts";
import { recordTransaction, runtimePersistence, type RuntimePersistence, type RuntimePersistenceInput } from "../storage/runtime-records.ts";
import type { RuntimeArchiveStore } from "../storage/runtime-record-maintenance.ts";
import { artifactMimeType, artifactPreviewable, type ProcessArtifact } from "./process-artifacts.ts";

export interface ArtifactRegistrationFile { readonly path: string; readonly title?: string }
export interface RegistrationVersion { readonly path: string; readonly bytes: number; readonly sha256: string }
/** Only the snapshot owner can identify the exact member that was checked. */
export class ArtifactCheckError extends AppError {
  readonly version: RegistrationVersion;
  constructor(error: AppError, version: RegistrationVersion) {
    super(error.code, error.message, error.status, error.details);
    this.version = version;
  }
}
/** Application check on the exact candidate, before any file in the batch is published. */
export type ArtifactCheck = (candidate: RegistrationVersion & {
  readonly content: Uint8Array;
  readCompanion(suffix: string): Promise<Uint8Array | undefined>;
}) => Promise<void>;
export interface RegisteredArtifact extends ProcessArtifact {
  readonly registration: { readonly status: "registered"; readonly versionId: string; readonly registeredAt: number; readonly sourceRunId: string };
}
export interface StoredRegisteredArtifact extends RegisteredArtifact { readonly storageKind: "archive"; readonly storageRef: string }
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_BATCH_BYTES = 100 * 1024 * 1024;

/** The sole commit authority for file delivery, independent of assessment and Run state.
 * Blobs precede the atomic descriptor transaction. Unreferenced blobs are harmless
 * on failure; deterministic version identities make uncertain commits retryable.
 */
export class ArtifactRegistrationService {
  private readonly state: RuntimePersistence;
  private readonly archive: RuntimeArchiveStore;
  private readonly clock: () => number;
  private readonly check?: ArtifactCheck;
  constructor(state: RuntimePersistenceInput, archive: RuntimeArchiveStore, clock = Date.now, check?: ArtifactCheck) {
    this.check = check;
    this.archive = archive;
    this.clock = clock;
    this.state = runtimePersistence(state);
    if (!archive.get) throw new TypeError("Artifact storage must support immediate reads");
  }

  async list(owner: string, runId: string): Promise<StoredRegisteredArtifact[]> {
    return (await this.state.records.find("registered_artifacts", { run_id: runId, owner_user_id: owner }))
      .map(row => JSON.parse(row.descriptor_json) as StoredRegisteredArtifact).sort((a, b) => a.registration.registeredAt - b.registration.registeredAt || a.id.localeCompare(b.id));
  }

  /** Build authorized snapshot bindings from committed records, never Tool text.
   * Verify stored bytes before the synchronous assessment resolver can accept them. */
  async assessmentSnapshots(owner: string, runId: string): Promise<AssessmentRegisteredArtifact[]> {
    if (!(await this.state.records.find("runs", { id: runId, owner_user_id: owner })).length) throw notFound("Run");
    const rows = await this.state.records.find("registered_artifacts", { run_id: runId, owner_user_id: owner });
    const result: AssessmentRegisteredArtifact[] = [];
    const verified = new Map<string, boolean>();
    for (const row of rows) {
      const artifact = JSON.parse(row.descriptor_json) as StoredRegisteredArtifact;
      if (artifact.runId !== runId || artifact.id !== row.artifact_id || artifact.registration?.status !== "registered"
        || artifact.registration.versionId !== artifact.sha256 || !/^[a-f0-9]{64}$/.test(artifact.sha256 ?? "")
        || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 0) throw badRequest("Invalid registered artifact descriptor");
      const key = JSON.stringify([artifact.storageRef, artifact.sha256, artifact.bytes]);
      if (!verified.has(key)) {
        try { await this.read(artifact); verified.set(key, true); } catch { verified.set(key, false); }
      }
      result.push({ artifactRef: registeredArtifactRef(artifact), artifactId: artifact.id, runId,
        sourceRunId: artifact.registration.sourceRunId, path: artifact.path, snapshotVersionId: artifact.registration.versionId,
        sha256: artifact.sha256!, bytes: artifact.bytes, integrity: verified.get(key) ? "verified" : "unavailable" });
    }
    return result;
  }

  async read(artifact: StoredRegisteredArtifact): Promise<Buffer> {
    const content = Buffer.from(await this.archive.get!(artifact.storageRef));
    if (content.length !== artifact.bytes || digest(content) !== artifact.sha256) throw new Error("Registered artifact snapshot checksum mismatch");
    return content;
  }

  async register(input: { owner: string; runId: string; workspaceRoot: string; files: readonly ArtifactRegistrationFile[];
    /** Supplied only by Runtime for a determined set, never decoded from model files. */
    expectedVersions?: readonly RegistrationVersion[];
    /** Trusted compatibility adapter only, never Tool input. */ legacy?: readonly ProcessArtifact[] }): Promise<RegisteredArtifact[]> {
    if (input.files.length < 1 || input.files.length > 64) throw badRequest("Register between 1 and 64 files");
    const run = (await this.state.records.find("runs", { id: input.runId, owner_user_id: input.owner }))[0];
    if (!run) throw notFound("Run");
    if (input.expectedVersions && input.expectedVersions.length !== input.files.length) throw conflict("Registration selection changed");
    let total = 0;
    const snapshots: { artifact: StoredRegisteredArtifact; content: Buffer }[] = [];
    for (const file of input.files) {
      const { path, content } = await snapshotWorkspaceFile(input.workspaceRoot, file.path, MAX_BATCH_BYTES - total);
      total += content.length;
      if (snapshots.some(item => item.artifact.path === path)) throw badRequest("Registration batch contains duplicate paths");
      const sha256 = digest(content);
      const expected = input.expectedVersions?.[snapshots.length];
      if (input.expectedVersions && (!expected || expected.path !== path || expected.bytes !== content.length || expected.sha256 !== sha256)) {
        throw conflict("Workspace version changed before registration. Review the current files and select the intended version.", {
          code: "artifact_registration_version_changed", path,
        });
      }
      const legacy = input.legacy?.find(item => item.path === path && item.sha256 === sha256 && item.bytes === content.length && item.role === "final");
      if (input.legacy && !legacy) throw badRequest("Legacy delivery changed before registration");
      const artifact: StoredRegisteredArtifact = {
        ...(legacy ?? {}), runId: run.id, id: legacy?.id ?? digest(JSON.stringify([input.owner, run.id, path, sha256])),
        path, name: basename(path), ...(file.title === undefined ? {} : { title: file.title }), bytes: content.length, sha256,
        mimeType: artifactMimeType(path), previewable: artifactPreviewable(path), role: legacy?.role ?? "process",
        sourceTool: legacy?.sourceTool ?? "register_artifacts",
        registration: { status: "registered", versionId: sha256, registeredAt: this.clock(), sourceRunId: run.id },
        storageKind: "archive", storageRef: legacy ? `artifacts/${sha256}.bin` : `artifacts/${digest(input.owner)}/${sha256}.bin`,
      };
      snapshots.push({ artifact, content });
    }
    if (this.check && !input.legacy) for (const { artifact, content } of snapshots) {
      const version = { path: artifact.path, sha256: artifact.sha256!, bytes: content.length };
      const candidate: Parameters<ArtifactCheck>[0] = { ...version, content: Uint8Array.from(content),
        async readCompanion(suffix) {
          if (!/^\.[\w.-]{1,64}$/.test(suffix)) throw badRequest("Invalid companion file suffix");
          try { return (await snapshotWorkspaceFile(input.workspaceRoot, artifact.path + suffix, 64 * 1024)).content; }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw error;
          }
        } };
      try { await this.check(candidate); }
      catch (error) {
        if (error instanceof AppError) throw new ArtifactCheckError(error, version);
        throw error;
      }
    }
    for (const { artifact, content } of snapshots) {
      await this.archive.put(artifact.storageRef, content, artifact.sha256!);
      // A storage adapter must make acknowledged content readable before publishing.
      await this.read(artifact);
    }
    return recordTransaction(this.state, async () => {
      const current = (await this.state.records.find("runs", { id: run.id, owner_user_id: input.owner }))[0];
      if (!current) throw notFound("Run");
      // Materialize the existing parent ownership chain in the same transaction.
      // Parents discover child deliveries without gaining access to child workspaces.
      const owners = [current];
      const visited = new Set([current.id]);
      while (owners.at(-1)!.parent_run_id) {
        const parent = (await this.state.records.find("runs", { id: owners.at(-1)!.parent_run_id!, owner_user_id: input.owner }))[0];
        if (!parent || visited.has(parent.id)) throw forbidden("Invalid parent artifact ownership chain");
        owners.push(parent); visited.add(parent.id);
      }
      const result: RegisteredArtifact[] = [];
      for (const { artifact } of snapshots) {
        let committed = artifact;
        for (const owner of owners) {
          // Path/content identity is scoped to the originating Run, never just a digest.
          const existing = (await this.list(input.owner, owner.id)).filter(item => item.registration.sourceRunId === run.id
            && item.path === artifact.path);
          const prior = existing.find(item => item.sha256 === artifact.sha256);
          const descriptor = prior ?? { ...artifact, runId: owner.id };
          if (!prior) await this.state.records.insert("registered_artifacts", {
            run_id: owner.id, artifact_id: descriptor.id, owner_user_id: input.owner,
            conversation_id: owner.conversation_id, descriptor_json: JSON.stringify(descriptor), created_at: descriptor.registration.registeredAt,
          });
          if (owner.id === run.id) committed = descriptor;
        }
        result.push(publicRegisteredArtifact(committed));
      }
      return result;
    });
  }
}

export function publicRegisteredArtifact({ storageKind: _kind, storageRef: _ref, ...artifact }: StoredRegisteredArtifact): RegisteredArtifact { return { ...artifact, artifactRef: registeredArtifactRef(artifact) }; }

async function snapshotWorkspaceFile(workspaceRoot: string, requestedPath: string, remainingBytes: number): Promise<{ path: string; content: Buffer }> {
  const path = requestedPath.replace(/^@workspace\//u, "").replaceAll("\\", "/");
  if (!path || path.includes("\0") || isAbsolute(path) || path.split("/").some(part => !part || part === "." || part === "..")
    || path.split("/")[0] === ".agentloop") throw forbidden("Artifact path must be inside the current workspace");
  const root = await realpath(workspaceRoot);
  const target = await realpath(resolve(root, path));
  const offset = relative(root, target);
  if (offset.split(sep)[0] === ".agentloop" || !offset || offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset)) throw forbidden("Artifact path escapes the current workspace");
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw badRequest("Only regular workspace files can be registered");
    if (before.size > MAX_FILE_BYTES || before.size > remainingBytes) throw badRequest("Artifact exceeds the 50 MiB file or 100 MiB batch limit");
    // Bounded handle read: a growing file must not turn readFile into an unbounded allocation.
    const content = Buffer.alloc(before.size);
    let bytes = 0;
    while (bytes < content.length) {
      const read = await handle.read(content, bytes, content.length - bytes, bytes);
      if (!read.bytesRead) break;
      bytes += read.bytesRead;
    }
    const after = await handle.stat();
    const resolved = await realpath(resolve(root, path));
    const linked = await stat(target);
    if (linked.dev !== before.dev || linked.ino !== before.ino || bytes !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs || resolved !== target) throw badRequest("Artifact changed during snapshot; retry registration");
    return { path, content };
  } finally { await handle.close(); }
}
