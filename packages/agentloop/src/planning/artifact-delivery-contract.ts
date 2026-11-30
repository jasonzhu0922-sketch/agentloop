import type { EvidenceContract, EvidenceKind } from "./contracts.ts";

/** Physical delivery facts, independent of the available verifier catalog.
 * Requested format/content remain canonical target properties. Professional
 * checks belong to explicitly declared task/Skill requirements, not this floor.
 */
export const WORKSPACE_ARTIFACT_DELIVERY_FACTS: readonly EvidenceKind[] = Object.freeze(["artifact_path", "artifact_non_empty"]);

export function withWorkspaceArtifactDeliveryFacts(contract?: EvidenceContract): EvidenceContract {
  return {
    ...contract,
    requiredKinds: [...new Set([...(contract?.requiredKinds ?? []), ...WORKSPACE_ARTIFACT_DELIVERY_FACTS])],
    caveatPolicy: contract?.caveatPolicy ?? "none",
  };
}
