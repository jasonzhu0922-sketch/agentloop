import { createHash } from "node:crypto";
import type { CurrentDecisionView } from "./current-decision-view.ts";

/** Opaque, Run-scoped immutable snapshot identity. Never resolve by parsing
 * model-provided metadata or by looking up a content digest globally. */
export function registeredArtifactRef(artifact: { runId: string; id: string; registration: { versionId: string } }): string {
  return `ar_${createHash("sha256").update(JSON.stringify(["agentloop.artifactRef/v1", artifact.runId, artifact.id, artifact.registration.versionId])).digest("hex")}`;
}

/** Live incarnation handle. It never aliases a saved snapshot of equal bytes. */
export function workspaceArtifactRef(runId: string, path: string, observationVersionId: string): string {
  return `aw_${createHash("sha256").update(JSON.stringify(["agentloop.workspaceArtifactRef/v1", runId, path, observationVersionId])).digest("hex")}`;
}

export interface AssessmentRegisteredArtifact {
  readonly artifactRef: string;
  readonly artifactId: string;
  readonly runId: string;
  readonly sourceRunId: string;
  readonly path: string;
  readonly snapshotVersionId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly integrity: "verified" | "unavailable";
}

/** Host-only complete authority. Prompt directories are examples, never the
 * validation inventory. A registered snapshot is not a live workspace file. */
export interface AssessmentArtifactFacts {
  readonly schema: "agentloop.assessmentArtifactFacts/v1";
  readonly runId: string;
  readonly liveVersions: readonly { readonly artifactRef: string; readonly path: string; readonly versionId: string }[];
  readonly registeredSnapshots: readonly AssessmentRegisteredArtifact[];
}

export function assessmentArtifactFacts(runId: string, view: CurrentDecisionView | undefined,
  snapshots: readonly AssessmentRegisteredArtifact[]): AssessmentArtifactFacts {
  if (view !== undefined && view.identity.runId !== runId) throw new TypeError("Artifact facts belong to another Run");
  if (snapshots.some(snapshot => snapshot.runId !== runId)) throw new TypeError("Artifact snapshots belong to another Run");
  return { schema: "agentloop.assessmentArtifactFacts/v1", runId,
    liveVersions: (view?.workProducts.objects ?? []).flatMap(object => object.presence !== "present" || !object.currentVersionId
      ? [] : [{ artifactRef: workspaceArtifactRef(runId, object.path, object.currentVersionId), path: object.path, versionId: object.currentVersionId }]), registeredSnapshots: snapshots };
}

export function withRegisteredArtifactRef<T extends { readonly runId: string; readonly id: string; readonly registration?: { readonly versionId: string } }>(artifact: T): T & { readonly artifactRef?: string } {
  return artifact.registration ? { ...artifact, artifactRef: registeredArtifactRef({ ...artifact, registration: artifact.registration }) } : artifact;
}
