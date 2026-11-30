import { createHash } from "node:crypto";
import { posix } from "node:path";
import { resolveArtifactAcceptanceProfile, type ArtifactAcceptanceInput } from "../acceptance/artifact-acceptance.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { canonicalArtifactAcceptanceVerdict, parseJsonRecord } from "./tool-result-evidence.ts";
import { deriveWorkProductObservations, type WorkProductObservationState } from "./work-product-observations.ts";

/** Runtime-owned identity; persisted with the original check, never supplied by a model. */
export interface ArtifactAcceptanceIdentity {
  readonly schema: "agentloop.artifactAcceptanceIdentity/v1";
  readonly path: string;
  readonly versionId: string;
  readonly sha256: string;
  readonly configurationDigest: string;
}

export function acceptanceDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stable(value)) ?? "undefined").digest("hex");
}

export function artifactAcceptanceIdentity(input: {
  readonly arguments: ArtifactAcceptanceInput;
  readonly observations: WorkProductObservationState;
  readonly configuration: unknown;
}): ArtifactAcceptanceIdentity | undefined {
  const artifactPath = posix.normalize(input.arguments.artifactPath.replaceAll("\\", "/"));
  const object = input.observations.objects.find(object => object.path === artifactPath);
  const version = object?.versions.find(version => version.id === object.currentVersionId);
  if (object?.presence !== "present" || version?.sha256 === undefined || (version.bytes ?? 0) <= 0) return undefined;
  const requiredChecks = arrayOfStrings(record(input.configuration)?.requiredChecks);
  return {
    schema: "agentloop.artifactAcceptanceIdentity/v1",
    path: object.path, versionId: version.id, sha256: version.sha256.toLowerCase(),
    configurationDigest: acceptanceConfigurationDigest({
      profileId: resolveArtifactAcceptanceProfile(input.arguments),
      checks: [...new Set([...(input.arguments.checks ?? []), ...requiredChecks])].sort(),
      configuration: input.configuration,
    }),
  };
}

/** Legacy callers still receive version-aware protection without enabling semantic projections. */
export function acceptanceObservations(runId: string, events: readonly RuntimeEvent[]): WorkProductObservationState {
  return deriveWorkProductObservations({ runId, workspaceId: runId, events: events.flatMap((event, index) => {
    const data = event.data;
    if (!["tool.completed", "tool.failed", "tool.rejected"].includes(event.type)
      || typeof data.toolCallId !== "string" || typeof data.toolName !== "string") return [];
    return [{ runId, workspaceId: runId, seq: index, evidence: {
      toolCallId: data.toolCallId, toolName: data.toolName,
      result: typeof data.result === "string" ? data.result : "",
      isError: event.type !== "tool.completed" || data.isError === true,
    } }];
  }) });
}

export function acceptedArtifactCheck(events: readonly RuntimeEvent[], identity: ArtifactAcceptanceIdentity | undefined,
  observations?: WorkProductObservationState): {
  readonly toolCallId: string;
  readonly resultRef?: unknown;
} | undefined {
  if (identity === undefined) return undefined;
  for (const event of [...events].reverse()) {
    if (event.type !== "tool.completed" || event.data.toolName !== "verify_artifact_acceptance" || event.data.isError === true) continue;
    const result = parseJsonRecord(event.data.result);
    if (result?.schema !== "agentloop.artifactAcceptance/v1"
      || !["accepted", "caveated"].includes(canonicalArtifactAcceptanceVerdict(result) ?? "")) continue;
    const annotation = record(result.acceptanceIdentity);
    const identityMatches = annotation !== undefined
      ? acceptanceDigest(annotation) === acceptanceDigest(identity)
      : legacyAcceptanceMatches(result, identity, observations, event.data.toolCallId);
    if (!identityMatches) continue;
    if (typeof event.data.toolCallId === "string") return {
      toolCallId: event.data.toolCallId,
      ...(event.data.resultRef === undefined ? {} : { resultRef: event.data.resultRef }),
    };
  }
  return undefined;
}

function acceptanceConfigurationDigest(input: { profileId: string; checks: readonly string[]; configuration: unknown }): string {
  const configuration = record(input.configuration) ?? {};
  const capabilities = configuration.capabilities;
  // The built-in verifier observes only bytes/path/integrity. A profile alias
  // cannot change those checks. Registered providers may interpret profiles,
  // so their identities keep the exact profile and capability configuration.
  const fileFactsOnly = Array.isArray(capabilities) && capabilities.length === 1
    && record(capabilities[0])?.id === "kernel.file"
    && arrayOfStrings(record(capabilities[0])?.profiles).every(profile => profile === "generic_file");
  return acceptanceDigest({ profileId: fileFactsOnly ? "generic_file" : input.profileId, checks: input.checks,
    evaluationContract: configuration.evaluationContract,
    capabilities: configuration.capabilities });
}

function legacyAcceptanceMatches(result: Record<string, unknown>, identity: ArtifactAcceptanceIdentity,
  observations: WorkProductObservationState | undefined, toolCallId: unknown): boolean {
  const artifact = record(result.artifact);
  if (observations === undefined || typeof toolCallId !== "string" || artifact?.path !== identity.path
    || typeof artifact.sha256 !== "string" || artifact.sha256.toLowerCase() !== identity.sha256) return false;
  const object = observations.objects.find(item => item.path === identity.path);
  const version = object?.versions.find(item => item.id === identity.versionId);
  const checkObservation = observations.observations.find(item => item.source.toolCallId === toolCallId
    && item.kind === "observed" && item.sha256?.toLowerCase() === identity.sha256);
  if (version?.observationIds.includes(checkObservation?.id ?? "") !== true) return false;
  const configurationDigest = acceptanceConfigurationDigest({
    profileId: String(artifact.profileId ?? artifact.kind ?? ""),
    checks: [...new Set(arrayOfStrings(result.requestedChecks))].sort(),
    configuration: { evaluationContract: result.evaluationContractDigest, capabilities: result.verifierCapabilities },
  });
  return configurationDigest === identity.configurationDigest;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, stable(value)]));
  return value;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function arrayOfStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
