import { canonicalArtifactFormatFamily } from "../shared/artifact-format.ts";

/** Registered implementation metadata, never accepted from model arguments or file contents. */
export interface ArtifactVerificationCapability {
  readonly id: string;
  readonly version: string;
  readonly profiles: readonly string[];
  readonly checks: readonly string[];
  readonly readiness: "ready" | "unavailable" | "unknown";
  readonly diagnostics?: string;
}

export const ARTIFACT_CHECK_EVIDENCE = Object.freeze({
  artifact_path: "artifact_path", artifact_non_empty: "artifact_non_empty",
  artifact_openable: "artifact_openable", format_matches_request: "format_matches_request",
  basic_navigation: "basic_navigation",
} as const);

/** Only file facts are intrinsic to Runtime. Type-specific checks must not
 * reappear as ready capabilities merely because a profile name is known.
 */
export function builtinArtifactVerificationCapabilities(): readonly ArtifactVerificationCapability[] {
  return [{ id: "kernel.file", version: "1", profiles: ["generic_file"], readiness: "ready",
    checks: ["artifact_path", "artifact_non_empty", "artifact_integrity", "artifact_readable"] }];
}

export function verificationProfileForTarget(target: { readonly kind?: string; readonly format?: string }): string {
  // The file-facts verifier is independent of the output family.
  const value = canonicalArtifactFormatFamily(target.format ?? target.kind ?? "file");
  if (value === "html_ppt") return value;
  if (["png", "jpg", "gif", "webp", "bmp", "svg"].includes(value)) return "image";
  if (["wav", "mp3", "ogg", "flac", "m4a", "aac"].includes(value)) return "audio";
  if (["js", "ts", "py", "sh", "mjs", "cjs", "tsx", "jsx"].includes(value)) return "code";
  if (["document", "presentation", "spreadsheet", "none", "file", "generic_file"].includes(value)) return "generic_file";
  return value;
}

export function checksForEvidenceKind(kind: string): readonly string[] {
  if (kind === "artifact_acceptance") return ["artifact_path", "artifact_non_empty"];
  return [kind];
}
