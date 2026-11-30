import type { RuntimeResultRecord } from "./runtime-result.ts";

/** Automatic recovery input selection is narrower than the audit catalog.
 * Keep current target versions and the latest valid computation provenance;
 * a matching path alone does not make every historic command a dependency. */
export function selectRecoveryResultInputs(results: readonly RuntimeResultRecord[], targetIds: ReadonlySet<string>): readonly RuntimeResultRecord[] {
  const current = new Map<string, RuntimeResultRecord>();
  const computations = new Map<string, RuntimeResultRecord>();
  for (const result of [...results].sort((a, b) => a.createdAt - b.createdAt)) {
    let value: any;
    try { value = JSON.parse(result.payload.content); } catch { continue; }
    const bindings = Array.isArray(value?.outputBindings) ? value.outputBindings : [];
    if (!bindings.some((binding: any) => targetIds.has(binding.targetId))) continue;
    if (value.computationEvidenceFailure) continue;
    if (value.exitCode !== undefined && value.exitCode !== 0 || value.timedOut === true) continue;
    for (const artifact of value.outputArtifacts ?? []) {
      if (targetIds.has(artifact.targetId) && typeof artifact.path === "string" && typeof artifact.sha256 === "string") current.set(artifact.path, result);
    }
    const receipt = value.computationReceipt;
    if (receipt?.schema === "agentloop.commandComputationReceipt/v1" && !value.computationEvidenceFailure) {
      const sources = receipt.sourceRefs ?? [];
      computations.set(JSON.stringify({ sources, facts: receipt.facts }), result);
    }
  }
  return [...new Map([...computations.values(), ...current.values()].map(result => [result.ref.resultId, result])).values()];
}
