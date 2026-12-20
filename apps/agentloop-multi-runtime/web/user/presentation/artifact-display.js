const EXECUTION_LOG_SUFFIXES = ["stdout.txt", "stderr.txt"];

/**
 * Execution stream captures are evidence, not user-facing artifacts. Keep this
 * classification in the Web projection; the Runtime artifact record remains
 * complete for diagnostics and explicit artifact access.
 */
export function isExecutionLogArtifact(artifact) {
  return [artifact?.name, artifact?.path]
    .filter((value) => typeof value === "string")
    .map((value) => value.trim().split(/[\\/]/).at(-1)?.toLowerCase() || "")
    .some((filename) => EXECUTION_LOG_SUFFIXES.some((suffix) => filename.endsWith(suffix)));
}

export function isFinalDeliveryArtifact(artifact) {
  if (artifact?.verification?.delivery === "uncommitted") return false;
  return artifact?.registration?.status === "registered"
    || artifact?.verification?.delivery === "committed" && artifact?.role === "final" && !isExecutionLogArtifact(artifact);
}

export function artifactVerificationLabel(artifact) {
  if (artifact?.verification?.delivery === "committed" && artifact?.role === "final") return "已交付";
  if (artifact?.registration?.status === "registered") return "已登记文件";
  if (isFinalDeliveryArtifact(artifact)) return "已交付";
  if (artifact?.verification?.result === "accepted") return "结果已验收，尚未交付";
  if (artifact?.verification?.file === "verified") return "文件检查通过，结果尚未验收";
  return "已生成，尚未验收";
}
