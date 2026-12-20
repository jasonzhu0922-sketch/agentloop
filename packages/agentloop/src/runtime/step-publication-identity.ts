import { createHash } from "node:crypto";
import type { StepEvidence } from "../planning/contracts.ts";

/** Identity of the exact user-facing candidate and its assessed delivery bindings. */
export function stepPublicationIdentityDigest(evidence: Pick<StepEvidence, "candidateOutput" | "deliveryCandidate">): string {
  const candidate = evidence.deliveryCandidate;
  const identity = {
    candidateOutput: evidence.candidateOutput,
    deliveryCandidate: candidate === undefined ? undefined : {
      output: candidate.output,
      deliveryBindings: candidate.deliveryBindings?.map(binding => ({
        targetId: binding.targetId,
        deliveryTargetId: binding.deliveryTargetId,
        path: binding.path,
        versionId: binding.versionId,
        sha256: binding.sha256,
        bytes: binding.bytes,
        observedByToolCallId: binding.observedByToolCallId,
        registrationToolCallId: binding.registrationToolCallId,
        declarationId: binding.declarationId,
      })),
      deliveryClaims: candidate.deliveryClaims.map(claim => ({
        targetId: claim.targetId,
        evidenceRefs: claim.evidenceRefs,
        artifact: claim.artifact,
        artifacts: claim.artifacts,
      })),
    },
  };
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
