import type { AgentLoopToolEvidence, RuntimeDeliveryCandidate, RuntimeDeliveryCandidateEvidenceKinds, RuntimeDeliveryClaim, RuntimeDeliveryReceipt } from "./contracts.ts";
import { runtimeEvidenceRecordsFromToolResult } from "./tool-result-evidence.ts";
import { deliverySurface, type CanonicalDeliveryTarget } from "./canonical-run-state.ts";
import type { WorkProductDeliveryBinding, WorkProductDeliveryTarget } from "./work-product-semantics.ts";
import { canonicalArtifactAcceptanceVerdict } from "./tool-result-evidence.ts";
import type { StepSemanticFrame } from "./step-semantic-frame.ts";
import { artifactMatchesExpectedTarget } from "./tool-progress-policy.ts";
import type { WorkProductObservationState } from "./work-product-observations.ts";

export function normalizeDeliveryCandidate(input: {
  readonly output: string;
  readonly evidenceKinds?: Partial<RuntimeDeliveryCandidateEvidenceKinds>;
  readonly caveats?: readonly string[];
  readonly sourceToolCallIds?: readonly string[];
  readonly deliveryClaims?: readonly RuntimeDeliveryClaim[];
  readonly deliveryReceipt?: RuntimeDeliveryReceipt;
}): RuntimeDeliveryCandidate {
  const satisfied = uniqueStrings(input.evidenceKinds?.satisfied ?? []);
  const caveated = uniqueStrings(input.evidenceKinds?.caveated ?? []);
  const failed = uniqueStrings(input.evidenceKinds?.failed ?? []);
  const caveats = uniqueStrings(input.caveats ?? []);
  return {
    schema: "agentloop.runtimeDeliveryCandidate/v1",
    output: input.output.trim(),
    caveats,
    evidenceKinds: {
      satisfied,
      caveated,
      failed,
    },
    sourceToolCallIds: uniqueStrings(input.sourceToolCallIds ?? []),
    deliveryClaims: normalizeDeliveryClaims(input.deliveryClaims ?? []),
    ...(input.deliveryReceipt === undefined ? {} : { deliveryReceipt: input.deliveryReceipt }),
  };
}

export function deliveryCandidateCaveats(candidate: RuntimeDeliveryCandidate): readonly string[] {
  return candidate.caveats;
}

export function deliveryCandidateMentionsCaveat(output: string, caveat: string): boolean {
  return new RegExp(escapeRegExp(caveat), "iu").test(output);
}

export function appendDeliveryCandidateCaveats(
  candidate: RuntimeDeliveryCandidate,
): RuntimeDeliveryCandidate {
  const caveats = deliveryCandidateCaveats(candidate);
  if (caveats.length === 0) return candidate;
  const missing = caveats.filter((caveat) => !deliveryCandidateMentionsCaveat(candidate.output, caveat));
  if (missing.length === 0) return candidate;
  const heading = /[\u3400-\u9fff]/u.test(candidate.output) ? "## 限制说明" : "## Limitations";
  return {
    ...candidate,
    output: [
      candidate.output.trimEnd(),
      "",
      heading,
      "",
      ...missing.map((caveat) => `- ${caveat}`),
    ].join("\n"),
  };
}

export function buildRuntimeDeliveryCandidate(input: {
  readonly output: string;
  readonly stepSemanticFrame?: Pick<StepSemanticFrame, "completionBoundary" | "evidenceMode" | "phaseRole">;
  readonly toolEvidence: readonly AgentLoopToolEvidence[];
  /** Runtime-owned delivery target; never infer it from the model's prose. */
  readonly expectedArtifactKind?: string;
  /** Concrete output format such as pdf, distinct from semantic kind document. */
  readonly expectedArtifactFormat?: string;
  readonly caveats?: readonly string[];
  readonly sourceToolCallIds?: readonly string[];
  /** Every owned canonical target, including conversation delivery. */
  readonly deliveryTargets?: readonly Pick<CanonicalDeliveryTarget, "targetId" | "surface" | "ifMatches" | "noMatch">[];
  readonly artifactBindings?: readonly WorkProductDeliveryBinding[];
  readonly artifactTargets?: readonly WorkProductDeliveryTarget[];
  readonly artifactObservations?: WorkProductObservationState;
}): RuntimeDeliveryCandidate {
  const evidenceKinds = collectEvidenceKinds(
    input.toolEvidence,
    input.expectedArtifactKind,
    input.expectedArtifactFormat,
  );
  const deliveryReceipt = collectDeliveryReceipt(
    input.toolEvidence,
    input.expectedArtifactKind,
    input.expectedArtifactFormat,
  );
  const fileClaims = deliveryClaimsForCurrentTargetBindings(input.artifactBindings ?? [], input.toolEvidence,
    input.artifactTargets ?? [], input.artifactObservations);
  return appendDeliveryCandidateCaveats(normalizeDeliveryCandidate({
    output: input.output,
    evidenceKinds,
    // A completion requirement names evidence to assess, not a limitation
    // observed in this result. Only actual caveat content belongs in output.
    caveats: input.caveats ?? [],
    sourceToolCallIds: input.sourceToolCallIds ?? input.toolEvidence.map((item) => item.toolCallId),
    // A claim names the presented result; it does not approve its meaning.
    // Both surfaces enumerate the same canonical inventory. Only a file claim
    // requires a current, accepted physical binding.
    deliveryClaims: (input.deliveryTargets ?? []).flatMap((target) => {
      if (deliverySurface(target) === "conversation") return input.output.trim().length === 0 ? [] : [{
        targetId: target.targetId,
        evidenceRefs: target.noMatch?.results.map(item => item.resultId) ?? uniqueStrings(input.sourceToolCallIds ?? input.toolEvidence.map((item) => item.resultRef?.resultId ?? item.toolCallId)),
      }];
      return fileClaims.filter(claim => claim.targetId === target.targetId);
    }),
    ...(deliveryReceipt === undefined ? {} : { deliveryReceipt }),
  }));
}

function normalizeDeliveryClaims(values: readonly RuntimeDeliveryClaim[]): RuntimeDeliveryClaim[] {
  const byTarget = new Map<string, RuntimeDeliveryClaim>();
  for (const value of values) {
    const targetId = value.targetId.trim();
    if (targetId.length === 0) continue;
    const previous = byTarget.get(targetId);
    const evidenceRefs = uniqueStrings([...(previous?.evidenceRefs ?? []), ...value.evidenceRefs]);
    // A target cannot have two competing current physical identities in one
    // candidate. Leave the first validated binding intact; Assessment will
    // reject a malformed caller rather than merging unrelated evidence.
    if (previous?.artifact !== undefined && value.artifact !== undefined
      && (previous.artifact.path !== value.artifact.path || previous.artifact.versionId !== value.artifact.versionId
        || previous.artifact.sha256 !== value.artifact.sha256)) continue;
    byTarget.set(targetId, {
      targetId,
      evidenceRefs,
      ...(previous?.artifact === undefined && value.artifact === undefined ? {} : { artifact: previous?.artifact ?? value.artifact! }),
      ...(previous?.artifacts === undefined && value.artifacts === undefined ? {} : { artifacts: previous?.artifacts ?? value.artifacts! }),
    });
  }
  return [...byTarget.values()];
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectEvidenceKinds(
  evidence: readonly AgentLoopToolEvidence[],
  expectedArtifactKind?: string,
  expectedArtifactFormat?: string,
): RuntimeDeliveryCandidateEvidenceKinds {
  const satisfied = new Set<string>();
  const caveated = new Set<string>();
  const failed = new Set<string>();
  let hasDeliveryReceipt = false;
  for (const item of evidence) {
    if (item.isError) continue;
    const parsed = parseJsonRecord(item.result);
    if (parsed === undefined) continue;
    const records = [parsed, parseJsonRecord(parsed.evidenceReceipt), parseJsonRecord(parsed.artifactReceipt)];
    for (const record of records) {
      if (record === undefined) continue;
      const deliveryReceipt = deliveryReceiptFromRecord(record, item.toolCallId);
      if (
        deliveryReceipt !== undefined
        && artifactMatchesExpectedTarget(
          {
            path: deliveryReceipt.artifact.path,
            ...(deliveryReceipt.artifact.kind === undefined ? {} : { artifactKind: deliveryReceipt.artifact.kind }),
          },
          expectedArtifactKind,
          expectedArtifactFormat,
        )
      ) hasDeliveryReceipt = true;
      const evidenceKinds = isPlainRecord(record.evidenceKinds) ? record.evidenceKinds : undefined;
      collectStrings(evidenceKinds?.satisfied, satisfied);
      collectStrings(evidenceKinds?.caveated, caveated);
      collectStrings(evidenceKinds?.failed, failed);
    }
  }
  if (hasDeliveryReceipt) satisfied.add("delivery_receipt");
  return {
    satisfied: [...satisfied].sort(),
    caveated: [...caveated].sort(),
    failed: [...failed].sort(),
  };
}

function collectDeliveryReceipt(
  evidence: readonly AgentLoopToolEvidence[],
  expectedArtifactKind?: string,
  expectedArtifactFormat?: string,
): RuntimeDeliveryReceipt | undefined {
  const receipts: RuntimeDeliveryReceipt[] = [];
  for (const item of evidence) {
    if (item.isError) continue;
    const parsed = parseJsonRecord(item.result);
    if (parsed === undefined) continue;
    const records = [parsed, parseJsonRecord(parsed.evidenceReceipt), parseJsonRecord(parsed.artifactReceipt)];
    for (const record of records) {
      const receipt = record === undefined ? undefined : deliveryReceiptFromRecord(record, item.toolCallId);
      if (receipt !== undefined) receipts.push(receipt);
    }
  }
  // Runtime evidence may contain process receipts before the final artifact
  // receipt. Select only a target-compatible receipt, and let a later
  // verification of that same target supersede its earlier observation.
  return receipts.filter((receipt) => artifactMatchesExpectedTarget(
    { path: receipt.artifact.path, ...(receipt.artifact.kind === undefined ? {} : { artifactKind: receipt.artifact.kind }) },
    expectedArtifactKind,
    expectedArtifactFormat,
  )).at(-1);
}

function deliveryReceiptFromRecord(record: Record<string, unknown>, toolCallId: string): RuntimeDeliveryReceipt | undefined {
  const schema = typeof record.schema === "string" ? record.schema : undefined;
  if (schema !== "agentloop.artifactAcceptance/v1") return undefined;
  const verdict = canonicalArtifactAcceptanceVerdict(record);
  if (verdict !== "accepted" && verdict !== "caveated") return undefined;
  const artifact = isPlainRecord(record.artifact) ? record.artifact : undefined;
  const path = typeof artifact?.path === "string" && artifact.path.trim().length > 0 ? artifact.path : undefined;
  if (path === undefined) return undefined;
  const bytes = typeof artifact?.bytes === "number" && Number.isFinite(artifact.bytes) ? artifact.bytes : undefined;
  const sha256 = typeof artifact?.sha256 === "string" && artifact.sha256.trim().length > 0 ? artifact.sha256 : undefined;
  const kind = typeof artifact?.kind === "string" ? artifact.kind : typeof artifact?.profileId === "string" ? artifact.profileId : undefined;
  const caveats = Array.isArray(record.caveats)
    ? record.caveats.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  return {
    schema: "agentloop.runtimeDeliveryReceipt/v1",
    artifact: { path, ...(bytes === undefined ? {} : { bytes }), ...(sha256 === undefined ? {} : { sha256 }), ...(kind === undefined ? {} : { kind }) },
    verdict,
    caveats,
    sourceToolCallId: toolCallId,
  };
}

function collectStrings(value: unknown, output: Set<string>): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (typeof item === "string" && item.trim().length > 0) output.add(item.trim());
  }
}

function parseJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * A claim requires a receipt for every selected member. Registration and
 * optional acceptance remain distinct evidence for the same version.
 */
export function deliveryClaimsForCurrentTargetBindings(
  bindings: readonly {
    readonly targetId: string;
    readonly deliveryTargetId: string;
    readonly path: string;
    readonly versionId: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly observedByToolCallId: string;
    readonly registrationToolCallId?: string;
  }[],
  evidence: readonly AgentLoopToolEvidence[],
  targets: readonly { readonly targetId: string; readonly deliveryTargetId?: string }[],
  observations?: WorkProductObservationState,
): NonNullable<RuntimeDeliveryCandidate["deliveryClaims"]> {
  const acceptances = acceptedArtifactVersions(evidence, bindings, observations);
  const accepted = bindings.flatMap((binding) => {
    const acceptanceToolCallId = acceptances.get(`${binding.path}\u0000${binding.sha256.toLowerCase()}`);
    const registrationToolCallId = binding.registrationToolCallId ?? (observations === undefined
      ? evidence.find(item => !item.isError && item.toolName === "register_artifacts"
        && runtimeEvidenceRecordsFromToolResult(item.result).some(record => record.schema === "agentloop.artifactRegistration/v1"
          && Array.isArray(record.artifacts) && record.artifacts.some(artifact => isPlainRecord(artifact)
            && artifact.path === binding.path && artifact.sha256 === binding.sha256 && artifact.bytes === binding.bytes)))?.toolCallId
      : observations.observations.find(item => item.path === binding.path && item.source.toolName === "register_artifacts"
        && item.operationStatus === "succeeded" && item.kind === "observed"
        && observations.objects.some(object => object.path === binding.path
          && object.versions.some(version => version.id === binding.versionId && version.observationIds.includes(item.id))))?.source.toolCallId);
    if (acceptanceToolCallId === undefined && registrationToolCallId === undefined) return [];
    return [{
      targetId: binding.deliveryTargetId,
      instanceId: binding.targetId,
      evidenceRefs: [binding.observedByToolCallId, (registrationToolCallId ?? acceptanceToolCallId)!],
      artifact: {
        path: binding.path,
        versionId: binding.versionId,
        sha256: binding.sha256,
        bytes: binding.bytes,
        observedByToolCallId: binding.observedByToolCallId,
        acceptanceToolCallId: acceptanceToolCallId ?? "",
        ...(registrationToolCallId === undefined ? {} : { registrationToolCallId }),
      },
    }];
  });
  const byTarget = new Map<string, typeof accepted>();
  for (const claim of accepted) byTarget.set(claim.targetId, [...(byTarget.get(claim.targetId) ?? []), claim]);
  return [...byTarget.entries()].filter(([targetId, claims]) => {
    const expected = targets.filter((target) => (target.deliveryTargetId ?? target.targetId) === targetId);
    const selected = bindings.filter((binding) => binding.deliveryTargetId === targetId);
    return selected.length === claims.length && expected.length > 0
      && expected.every((target) => claims.some((claim) => claim.instanceId === target.targetId));
  }).map(([targetId, claims]) => ({
    targetId,
    evidenceRefs: claims.flatMap((claim) => claim.evidenceRefs),
    ...(claims.length === 1 ? { artifact: claims[0]!.artifact } : { artifacts: claims.map((claim) => claim.artifact!) }),
  }));
}
/** Exact committed verifier identities shared by execution and delivery claims. */
export function acceptedArtifactVersions(
  evidence: readonly AgentLoopToolEvidence[],
  bindings?: readonly { readonly path: string; readonly versionId: string; readonly sha256: string; readonly observedByToolCallId?: string }[],
  observations?: WorkProductObservationState,
): ReadonlyMap<string, string> {
  const acceptances = new Map<string, string>();
  for (const [index, item] of evidence.entries()) {
    if (item.isError || item.toolName !== "verify_artifact_acceptance") continue;
    for (const result of runtimeEvidenceRecordsFromToolResult(item.result)) {
      if (result.schema !== "agentloop.artifactAcceptance/v1") continue;
      const artifact = isPlainRecord(result.artifact) ? result.artifact : undefined;
      const path = typeof artifact?.path === "string" ? artifact.path : undefined;
      const sha256 = typeof artifact?.sha256 === "string" ? artifact.sha256.toLowerCase() : undefined;
      if (path === undefined || sha256 === undefined || !["accepted", "caveated"].includes(canonicalArtifactAcceptanceVerdict(result) ?? "")) continue;
      if (bindings !== undefined && !bindings.some((binding) => {
        if (binding.path !== path || binding.sha256.toLowerCase() !== sha256) return false;
        if (observations !== undefined) {
          const object = observations.objects.find(object => object.path === binding.path);
          const version = object?.versions.find(version => version.id === binding.versionId);
          return observations.observations.some(observation => observation.source.toolCallId === item.toolCallId
            && observation.source.toolName === "verify_artifact_acceptance"
            && observation.kind === "observed" && observation.sha256 === binding.sha256
            && version?.observationIds.includes(observation.id));
        }
        if (artifact?.versionId !== undefined) return artifact.versionId === binding.versionId;
        // Legacy receipts carry path/hash. Bind them only after the committed
        // producer of this incarnation, never to an identical-byte later write.
        const producerIndex = evidence.findIndex((entry) => entry.toolCallId === binding.observedByToolCallId);
        return producerIndex >= 0 && producerIndex < index;
      })) continue;
      acceptances.set(`${path}\u0000${sha256}`, item.toolCallId);
    }
  }
  return acceptances;
}
