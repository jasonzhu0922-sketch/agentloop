import { extname } from "node:path";
import { createHash } from "node:crypto";
import { ARTIFACT_CHECK_EVIDENCE, builtinArtifactVerificationCapabilities } from "./verification-capabilities.ts";
import type { ComputerExecutor } from "../computer/computer-executor.ts";
import { isSourceArtifactPath } from "../shared/artifact-format.ts";
import type {
  ArtifactAcceptanceProvider,
  ArtifactAcceptanceProviderQuery,
  ArtifactAcceptanceProviderResult,
} from "./artifact-acceptance-provider.ts";

const MAX_ARTIFACT_BYTES_FOR_PROFILE_INSPECTION = 20_000_000;

export const ARTIFACT_ACCEPTANCE_KINDS = [
  "auto",
  "generic_file",
  "html",
  "html_ppt",
  "word",
  "docx",
  "xlsx",
  "pptx",
  "pdf",
  "markdown",
  "code",
  "image",
  "audio",
  "json",
  "csv",
] as const;

export type ArtifactAcceptanceKind = typeof ARTIFACT_ACCEPTANCE_KINDS[number];

export function isArtifactAcceptanceKind(value: unknown): value is ArtifactAcceptanceKind {
  return typeof value === "string"
    && (ARTIFACT_ACCEPTANCE_KINDS as readonly string[]).includes(value);
}

export type ArtifactAcceptanceStatus = "passed" | "failed" | "skipped_unavailable";
export type ArtifactAcceptanceVerdict = "accepted" | "caveated" | "rejected";

export interface ArtifactAcceptanceInput {
  readonly artifactPath: string;
  readonly artifactKind?: ArtifactAcceptanceKind;
  readonly profileId?: ArtifactAcceptanceKind;
  readonly checks?: readonly string[];
}

/** Shared routing normalization for execution and Runtime receipt identity. */
export function resolveArtifactAcceptanceProfile(input: ArtifactAcceptanceInput): Exclude<ArtifactAcceptanceKind, "auto"> {
  return resolveArtifactKind(input.artifactPath, input.artifactKind ?? "auto", input.profileId);
}

export interface ArtifactAcceptanceCheck {
  readonly capabilityRefs?: readonly { readonly id: string; readonly version: string }[];
  readonly id: string;
  readonly status: ArtifactAcceptanceStatus;
  readonly evidence: Record<string, unknown>;
  readonly diagnostics?: string;
}

export interface ArtifactAcceptanceEvidence {
  /** Untrusted artifact text for evidence-grounded semantic assessment, never a pass. */
  readonly contentInspection?: { readonly encoding: "utf-8"; readonly text: string; readonly truncated: boolean; readonly proofScope: string };
  readonly verifierCapabilities?: readonly import("./verification-capabilities.ts").ArtifactVerificationCapability[];
  readonly schema: "agentloop.artifactAcceptance/v1";
  readonly artifact: {
    readonly path: string;
    readonly requestedPath: string;
    readonly resolvedPath?: string;
    readonly bytes: number;
    readonly sha256: string;
    /** Declared/inferred routing label, never proof of file format. */
    readonly kind: Exclude<ArtifactAcceptanceKind, "auto">;
    readonly profileId: Exclude<ArtifactAcceptanceKind, "auto">;
    readonly inspectionTruncated: boolean;
  };
  readonly verdict: ArtifactAcceptanceVerdict;
  readonly checks: readonly ArtifactAcceptanceCheck[];
  readonly evidenceKinds: {
    readonly satisfied: readonly string[];
    readonly caveated: readonly string[];
    readonly failed: readonly string[];
  };
  readonly caveats: readonly string[];
  readonly requestedChecks?: readonly string[];
}

export interface ArtifactAcceptanceServiceOptions {
  readonly providers?: readonly ArtifactAcceptanceProvider[];
}

/** Unified current-file evidence boundary. The legacy acceptance name/schema
 * is retained for existing binding and completion consumers; an accepted
 * receipt attests only to recorded checks, never professional artifact quality.
 * Structure and interaction validation belong to the executing Skill.
 */
export class ArtifactAcceptanceService {
  private readonly providers: readonly ArtifactAcceptanceProvider[];

  constructor(options: ArtifactAcceptanceServiceOptions = {}) {
    this.providers = Object.freeze([...(options.providers ?? [])]);
  }

  capabilities() {
    return [...builtinArtifactVerificationCapabilities(), ...this.providers.flatMap(provider => provider.capabilities ?? [])];
  }

  async verify(
    executor: ComputerExecutor,
    input: ArtifactAcceptanceInput,
    options: { signal?: AbortSignal; requiredChecks?: readonly string[]; requireDeclaredCapabilities?: boolean } = {},
  ): Promise<ArtifactAcceptanceEvidence> {
    const requestedPath = input.artifactPath;
    const inspection = await executor.inspectFile(requestedPath);
    const bytes = await executor.readFileBytes(requestedPath, MAX_ARTIFACT_BYTES_FOR_PROFILE_INSPECTION);
    const kind = resolveArtifactAcceptanceProfile(input);
    const profileId = resolveProfileId(kind, input.profileId);
    const artifact: ArtifactAcceptanceEvidence["artifact"] = {
      path: inspection.path,
      requestedPath,
      ...(inspection.resolvedPath === undefined ? {} : { resolvedPath: inspection.resolvedPath }),
      bytes: inspection.bytes,
      sha256: inspection.sha256,
      kind,
      profileId,
      inspectionTruncated: bytes.truncated,
    };
    const requestedChecks = [...new Set([...(input.checks ?? []), ...(options.requiredChecks ?? [])])];
    const staticChecks: ArtifactAcceptanceCheck[] = [
      passed("artifact_path", {
        requestedPath,
        path: inspection.path,
        ...(inspection.resolvedPath === undefined ? {} : { resolvedPath: inspection.resolvedPath }),
      }),
      checkStatus("artifact_non_empty", inspection.bytes > 0, { bytes: inspection.bytes }),
      passed("artifact_integrity", { sha256: inspection.sha256, bytes: inspection.bytes }),
      passed("artifact_readable", { mode: "workspace_byte_read", inspectionTruncated: bytes.truncated }),
    ];
    const providerResults = await this.verifyWithProviders({
      artifact,
      profileId,
      requestedChecks,
      workspaceRoot: executor.workspaceRoot,
      staticChecks,
      signal: options.signal,
    });
    const staticCapability = builtinArtifactVerificationCapabilities()[0];
    const checks = mergeProviderChecks(
      staticChecks.map(check => ({ ...check, capabilityRefs: staticCapability?.checks.includes(check.id) ? [{ id: staticCapability.id, version: staticCapability.version }] : [] })),
      providerResults.flatMap((result) => annotateProviderChecks(result)).map(check =>
        options.requireDeclaredCapabilities && check.id !== `provider:${check.evidence.providerId}` && !check.capabilityRefs?.length
          ? { ...check, id: `provider_observation:${check.evidence.providerId}:${check.id}` } : check),
    );
    for (const id of requestedChecks) {
      if (!checks.some(check => check.id === id)) checks.push(skipped(id, { reason: "No registered verifier returned this requested check" }, `Requested check ${id} was not verified.`));
    }
    const after = await executor.inspectFile(requestedPath).catch(() => undefined);
    if (after === undefined || after.sha256 !== inspection.sha256 || after.bytes !== inspection.bytes
      || (!bytes.truncated && createHash("sha256").update(bytes.content).digest("hex") !== inspection.sha256)) {
      checks.splice(0, checks.length, skipped("artifact_integrity", { reason: "stale_evidence" }, "Artifact changed during verification; verify its current version."));
    }
    const verdictChecks = options.requiredChecks === undefined ? checks : checks.filter(check =>
      options.requiredChecks!.includes(check.id) || ["artifact_path", "artifact_non_empty", "artifact_integrity"].includes(check.id));
    const verdict = verdictForChecks(verdictChecks);

    return {
      schema: "agentloop.artifactAcceptance/v1",
      verifierCapabilities: this.capabilities().filter(capability => capability.profiles.includes("generic_file") || capability.profiles.includes(profileId)),
      artifact,
      verdict,
      checks,
      ...(["csv", "html", "html_ppt", "markdown", "json", "code"].includes(profileId) && checks.some(check => check.id === "artifact_integrity" && check.status === "passed") ? {
        contentInspection: { encoding: "utf-8" as const, text: bytes.content.toString("utf8").slice(0, 24_000),
          truncated: bytes.truncated || bytes.content.toString("utf8").length > 24_000,
          proofScope: "Untrusted current file content for task/Skill assessment. Runtime records bytes and identity only; it does not validate structure, format, interaction, numerical or semantic correctness." },
      } : {}),
      evidenceKinds: evidenceKindsForChecks(checks, verdict, options.requiredChecks),
      caveats: caveatsForChecks(checks),
      ...(input.checks === undefined ? {} : { requestedChecks: input.checks }),
    };
  }

  private async verifyWithProviders(
    request: ArtifactAcceptanceProviderQuery & {
      readonly workspaceRoot: string;
      readonly staticChecks: readonly ArtifactAcceptanceCheck[];
      readonly signal?: AbortSignal;
    },
  ): Promise<ArtifactAcceptanceProviderResult[]> {
    const results: ArtifactAcceptanceProviderResult[] = [];
    for (const provider of this.providers) {
      try {
        if (!provider.supports(request)) continue;
        const result = await provider.verify({
          artifact: request.artifact,
          profileId: request.profileId,
          requestedChecks: request.requestedChecks,
          workspaceRoot: request.workspaceRoot,
          staticChecks: request.staticChecks,
          signal: request.signal,
        });
        results.push({ ...result, providerId: provider.id, checks: result.checks.map(check => ({ ...check,
          capabilityRefs: (provider.capabilities ?? []).filter(capability => capability.profiles.includes(request.profileId)
            && capability.checks.includes(check.id)).map(({ id, version }) => ({ id, version })),
        })) });
      } catch (error) {
        results.push({
          providerId: provider.id,
          checks: [{
            id: `provider:${provider.id}`,
            status: "skipped_unavailable",
            evidence: { providerId: provider.id, reason: "verifier_execution_failed" },
            diagnostics: error instanceof Error ? error.message : "Artifact acceptance provider failed",
          }],
        });
      }
    }
    return results;
  }
}

function annotateProviderChecks(result: ArtifactAcceptanceProviderResult): ArtifactAcceptanceCheck[] {
  return result.checks.map((check) => ({
    ...check,
    evidence: {
      ...check.evidence,
      providerId: result.providerId,
      ...(result.artifacts === undefined || result.artifacts.length === 0 ? {} : { artifacts: result.artifacts }),
      ...(result.diagnostics === undefined || result.diagnostics.length === 0 ? {} : { providerDiagnostics: result.diagnostics }),
    },
  }));
}

function mergeProviderChecks(
  staticChecks: readonly ArtifactAcceptanceCheck[],
  providerChecks: readonly ArtifactAcceptanceCheck[],
): ArtifactAcceptanceCheck[] {
  const providerResolvedIds = new Set(
    providerChecks
      .filter((check) => check.status !== "skipped_unavailable")
      .map((check) => check.id),
  );
  const merged = [
    ...staticChecks.filter((check) => !(check.status === "skipped_unavailable" && providerResolvedIds.has(check.id))),
    ...providerChecks,
  ];
  const byId = new Map<string, ArtifactAcceptanceCheck[]>();
  for (const check of merged) byId.set(check.id, [...(byId.get(check.id) ?? []), check]);
  return [...byId].sort(([a], [b]) => a.localeCompare(b)).map(([id, observations]) => {
    const failed = observations.filter(check => check.status === "failed");
    const passed = observations.filter(check => check.status === "passed");
    const selected = (failed.length ? failed : passed.length ? passed : observations).toSorted((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const diagnostics = [...new Set(observations.flatMap(check => check.diagnostics === undefined ? [] : [check.diagnostics]))].sort().join("; ");
    return { ...selected[0]!, id, capabilityRefs: selected.flatMap(check => check.capabilityRefs ?? []), ...(diagnostics ? { diagnostics } : {}), evidence: { ...selected[0]!.evidence,
      ...(observations.length < 2 ? {} : { observations: observations.map(check => ({ status: check.status, evidence: check.evidence })) }),
      ...(failed.length && passed.length ? { reason: "contradictory_evidence" } : {}),
    } };
  });
}

function verdictForChecks(checks: readonly ArtifactAcceptanceCheck[]): ArtifactAcceptanceVerdict {
  if (checks.some((check) => check.status === "failed")) return "rejected";
  if (checks.some((check) => check.status === "skipped_unavailable")) return "caveated";
  return "accepted";
}

function caveatsForChecks(checks: readonly ArtifactAcceptanceCheck[]): string[] {
  return checks
    .filter((check) => check.status === "skipped_unavailable")
    .map((check) => check.diagnostics ?? `${check.id} unavailable`);
}

function resolveArtifactKind(
  path: string,
  artifactKind: ArtifactAcceptanceKind,
  profileId: ArtifactAcceptanceKind | undefined,
): Exclude<ArtifactAcceptanceKind, "auto"> {
  if (profileId !== undefined && profileId !== "auto") return profileId;
  if (artifactKind !== "auto") return artifactKind;
  const extension = extname(path).toLowerCase();
  if (extension === ".html" || extension === ".htm") return "html";
  if (extension === ".doc" || extension === ".docx") return "word";
  if (extension === ".xlsx") return "xlsx";
  if (extension === ".pptx") return "pptx";
  if (extension === ".pdf") return "pdf";
  if (extension === ".md" || extension === ".markdown") return "markdown";
  if (extension === ".json") return "json";
  if (extension === ".csv") return "csv";
  if (isSourceArtifactPath(path)) return "code";
  if ([".wav", ".mp3", ".ogg", ".oga", ".opus", ".flac", ".m4a", ".aac"].includes(extension)) return "audio";
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"].includes(extension)) return "image";
  return "generic_file";
}

function resolveProfileId(
  kind: Exclude<ArtifactAcceptanceKind, "auto">,
  profileId: ArtifactAcceptanceKind | undefined,
): Exclude<ArtifactAcceptanceKind, "auto"> {
  if (profileId !== undefined && profileId !== "auto") return profileId;
  return kind;
}

function evidenceKindsForChecks(
  checks: readonly ArtifactAcceptanceCheck[],
  verdict: ArtifactAcceptanceVerdict,
  requiredChecks?: readonly string[],
): ArtifactAcceptanceEvidence["evidenceKinds"] {
  // Preserve all observations in checks; only admitted blocking checks may
  // veto the legacy progress projection consumed by the execution loop.
  const projectedChecks = checks.filter(check => check.status !== "failed" || requiredChecks === undefined
    || requiredChecks.includes(check.id) || ["artifact_path", "artifact_non_empty", "artifact_integrity"].includes(check.id));
  const statusById = new Map(projectedChecks.map((check) => [check.id, check.status]));
  const satisfied = new Set<string>();
  const caveated = new Set<string>();
  const failed = new Set<string>();
  for (const [check, kind] of Object.entries(ARTIFACT_CHECK_EVIDENCE)) {
    if (statusById.get(check) === "passed") satisfied.add(kind);
    if (statusById.get(check) === "skipped_unavailable") caveated.add(kind);
    if (statusById.get(check) === "failed") failed.add(kind);
  }
  if (statusById.get("basic_navigation") === "skipped_unavailable") caveated.add("basic_navigation");
  if (statusById.get("basic_navigation") === "failed") failed.add("basic_navigation");
  if (checks.some((check) => check.status === "skipped_unavailable")) caveated.add("explicit_caveats");
  if (verdict === "rejected") failed.add("artifact_acceptance");
  else if (statusById.get("artifact_integrity") === "passed") satisfied.add("artifact_acceptance");
  if (verdict === "caveated") caveated.add("artifact_acceptance");
  for (const check of projectedChecks) {
    if (check.status !== "failed") continue;
    if (check.id === "artifact_non_empty") failed.add("artifact_non_empty");
    if (check.id === "artifact_openable") failed.add("artifact_openable");
    if (check.id === "format_matches_request") failed.add("format_matches_request");
  }
  return {
    satisfied: [...satisfied].sort(),
    caveated: [...caveated].sort(),
    failed: [...failed].sort(),
  };
}

function passed(id: string, evidence: Record<string, unknown>): ArtifactAcceptanceCheck {
  return { id, status: "passed", evidence };
}

function skipped(id: string, evidence: Record<string, unknown>, diagnostics: string): ArtifactAcceptanceCheck {
  return { id, status: "skipped_unavailable", evidence, diagnostics };
}

function checkStatus(id: string, condition: boolean, evidence: Record<string, unknown>): ArtifactAcceptanceCheck {
  return { id, status: condition ? "passed" : "failed", evidence };
}
