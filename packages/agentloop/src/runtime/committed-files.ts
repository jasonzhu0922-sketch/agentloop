import { acceptedCanonicalDelivery, type CanonicalRunState } from "./canonical-run-state.ts";
import type { ProcessArtifact } from "./process-artifacts.ts";

/** A projection of the terminal bindings. Never infer delivery from workspace contents. */
export function committedFileProjection(state?: CanonicalRunState) {
  const committed = state?.terminal?.status === "completed" ? Object.values(state.targets).flatMap(target => {
    const claim = acceptedCanonicalDelivery(target);
    return (claim?.artifacts ?? (claim?.artifact ? [claim.artifact] : [])).map(file => ({ file, targetId: target.targetId }));
  }) : [];
  return (item: ProcessArtifact): ProcessArtifact => {
    if (item.runId !== state?.runId || (item.registration && (item.registration.sourceRunId !== item.runId
        || item.registration.versionId !== item.sha256))) return item;
    const samePath = committed.filter(({ file }) => file.path === item.path);
    if (!samePath.length) return item;
    const targetIds = samePath.filter(({ file }) => file.sha256 === item.sha256 && file.bytes === item.bytes).map(t => t.targetId);
    const accepted = targetIds.length > 0;
    return { ...item, role: accepted ? "final" : "process", verification: {
      file: item.verification?.file ?? "unverified", result: accepted ? "accepted" : "unverified",
      delivery: accepted ? "committed" : "uncommitted", targetIds, limitations: item.verification?.limitations ?? [],
    } };
  };
}
