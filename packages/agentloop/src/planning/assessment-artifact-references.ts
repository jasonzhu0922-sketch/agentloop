import { AppError } from "../shared/errors.ts";
import { workspaceArtifactRef, type AssessmentArtifactFacts } from "../runtime/artifact-reference.ts";
import type { StepAssessmentInput, ClaimDependencyAssessment } from "./contracts.ts";

export type AssessmentArtifactVersion = ClaimDependencyAssessment["versions"][number];
export interface ArtifactVersionSubmission {
  readonly artifactRef?: string;
  readonly path?: string;
  readonly versionId?: string;
  readonly identityKind?: "workspace_current" | "registered_snapshot";
}

function factsFor(input: StepAssessmentInput): AssessmentArtifactFacts {
  const facts = input.artifactFacts;
  if (facts) {
    if (facts.runId !== input.runId || facts.schema !== "agentloop.assessmentArtifactFacts/v1") {
      throw new AppError("ASSESSMENT_ERROR", "Artifact reference authority belongs to another Run", 422, { artifactReferenceError: "authority_scope_mismatch" });
    }
    return facts;
  }
  // Compatibility for existing embedded assessors. This admits only their
  // existing observation identities, never SHA values or Tool-body claims.
  return { schema: "agentloop.assessmentArtifactFacts/v1", runId: input.runId, registeredSnapshots: [], liveVersions: [
    ...(input.currentDecisionView?.workProducts.currentObjects ?? []).flatMap(object => !object.currentVersionId ? [] : [{ artifactRef: workspaceArtifactRef(input.runId, object.path, object.currentVersionId), path: object.path, versionId: object.currentVersionId }]),
    ...(input.currentDecisionView?.workProducts.deliveryTargets ?? []).map(target => ({ artifactRef: workspaceArtifactRef(input.runId, target.path, target.versionId), path: target.path, versionId: target.versionId })),
  ] };
}

export function resolveAssessmentArtifactVersion(input: StepAssessmentInput, submitted: ArtifactVersionSubmission, field: string): AssessmentArtifactVersion {
  const facts = factsFor(input);
  const snapshots = facts.registeredSnapshots.filter(snapshot => snapshot.runId === input.runId);
  const reject = (reason: string): never => {
    const available = [
      ...snapshots.filter(snapshot => submitted.path === undefined || snapshot.path === submitted.path || snapshot.artifactRef === submitted.artifactRef).map(snapshot => ({
        artifactRef: snapshot.artifactRef, path: snapshot.path, identityKind: "registered_snapshot", versionId: snapshot.snapshotVersionId, integrity: snapshot.integrity,
      })),
      ...facts.liveVersions.filter(version => submitted.path === undefined || version.path === submitted.path || version.artifactRef === submitted.artifactRef).map(version => ({ ...version, identityKind: "workspace_current" })),
    ];
    throw new AppError("ASSESSMENT_ERROR", `Invalid assessment: ${field} cites a non-current or unknown artifact version (${reason})`, 422, {
      artifactReferenceError: reason, field, runId: input.runId, planId: input.planId, stepId: input.step.id,
      submittedReference: submitted, identityKind: submitted.identityKind ?? (submitted.artifactRef ? "runtime_handle" : "legacy_path_version"),
      availableReferences: available.slice(0, 20), availableReferenceCount: available.length,
      instruction: "Copy an authorized artifactRef for an immutable registered snapshot, or the exact current workspace path/version. A snapshot does not establish the current workspace version or business correctness. Never re-export, bind or verify merely to repair this identity.",
    });
  };
  if (submitted.identityKind !== undefined && !["workspace_current", "registered_snapshot"].includes(submitted.identityKind)) return reject("invalid_identity_kind");
  if (submitted.artifactRef !== undefined) {
    const liveMatching = [...new Map(facts.liveVersions.filter(version => version.artifactRef === submitted.artifactRef)
      .map(version => [JSON.stringify([version.path, version.versionId]), version])).values()];
    if (liveMatching.length === 1) {
      const live = liveMatching[0]!;
      if (submitted.identityKind === "registered_snapshot") return reject("identity_kind_mismatch");
      if (submitted.path !== undefined && submitted.path !== live.path || submitted.versionId !== undefined && submitted.versionId !== live.versionId) return reject("workspace_identity_mismatch");
      return { path: live.path, versionId: live.versionId, artifactRef: live.artifactRef, identityKind: "workspace_current" };
    }
    const matching = snapshots.filter(snapshot => snapshot.artifactRef === submitted.artifactRef);
    if (matching.length !== 1) return reject(matching.length ? "ambiguous_snapshot_reference" : "unknown_or_unauthorized_artifact_ref");
    const snapshot = matching[0]!;
    if (snapshot.integrity !== "verified") return reject("snapshot_unavailable");
    if (submitted.identityKind === "workspace_current") return reject("identity_kind_mismatch");
    if (submitted.path !== undefined && submitted.path !== snapshot.path || submitted.versionId !== undefined && submitted.versionId !== snapshot.snapshotVersionId) return reject("snapshot_identity_mismatch");
    return { path: snapshot.path, versionId: snapshot.snapshotVersionId, artifactRef: snapshot.artifactRef, identityKind: "registered_snapshot" };
  }
  if (!submitted.path || !submitted.versionId) return reject("missing_artifact_identity");
  const live = facts.liveVersions.some(version => version.path === submitted.path && version.versionId === submitted.versionId);
  const matching = snapshots.filter(snapshot => snapshot.path === submitted.path && snapshot.snapshotVersionId === submitted.versionId);
  if (submitted.identityKind !== "workspace_current" && matching.length > 0) {
    if (matching.length > 1 || live && submitted.identityKind === undefined) return reject("ambiguous_legacy_version");
    return resolveAssessmentArtifactVersion(input, { ...submitted, artifactRef: matching[0]!.artifactRef }, field);
  }
  if (submitted.identityKind === "registered_snapshot") return reject("unknown_snapshot_version");
  if (!live) return reject("unknown_or_stale_workspace_version");
  return { path: submitted.path, versionId: submitted.versionId, ...(submitted.identityKind ? { identityKind: submitted.identityKind } : {}) };
}

export function artifactReferenceContract(input: StepAssessmentInput) {
  const facts = factsFor(input);
  return { schema: "agentloop.assessmentArtifactReferences/v1", runId: input.runId,
    instruction: "Use versions:[{artifactRef}] copied from Runtime receipts or this directory. Never author version IDs or derive a handle from a digest. Runtime determines whether the handle denotes a registered_snapshot or workspace_current fact. Snapshot references remain independent of live workspace changes and prove no business claim. Legacy path/version pairs are compatibility input only. Use identityKind:workspace_current only for a current live observation; a registered snapshot SHA cannot stand in for that observation identity. Directories may be truncated; validation uses the complete authoritative inventory.",
    registeredSnapshots: facts.registeredSnapshots.filter(snapshot => snapshot.runId === input.runId).slice(-64),
    registeredSnapshotCount: facts.registeredSnapshots.length,
    liveVersions: facts.liveVersions.slice(0, 24), liveVersionCount: facts.liveVersions.length };
}
