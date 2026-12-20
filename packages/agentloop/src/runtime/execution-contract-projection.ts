import type { RuntimeStepExecutionBinding, SuccessCriterion } from "../planning/contracts.ts";

/** Prompt-only encoding. Every reference resolves to exact content in this same JSON root. */
export function projectExecutionContractBinding(binding: RuntimeStepExecutionBinding, criteria: readonly SuccessCriterion[],
  encoding: "inline" | "references" = "inline"): unknown {
  // Native tools own current availability. Preserve producer restrictions
  // once per operation even if several receipts rely on the same operation.
  const { resolvedToolNames: _resolved, evidenceProducers, ...work } = binding;
  const byOperation = new Map<string, { capabilityId: string; skillId?: string; evidenceKinds: string[] }[]>();
  for (const { capabilityId, skillId, evidenceKind, resolvedToolNames } of evidenceProducers) {
    for (const name of resolvedToolNames) {
      const groups = byOperation.get(name) ?? [];
      const group = groups.find(item => item.capabilityId === capabilityId && item.skillId === skillId);
      if (group) group.evidenceKinds.push(evidenceKind);
      else groups.push({ capabilityId, ...(skillId ? { skillId } : {}), evidenceKinds: [evidenceKind] });
      byOperation.set(name, groups);
    }
  }
  const view = { ...work, ...(byOperation.size ? { evidenceByOperation: Object.fromEntries(byOperation) } : {}) };
  const contract = binding.evaluationContract;
  if (encoding !== "references" || contract === undefined) return view;
  let referenced = false;
  const requirements = contract.requirements.map(requirement => {
    const exact = JSON.stringify(requirement.criterion);
    const index = criteria.findIndex(criterion => JSON.stringify(criterion) === exact);
    if (index < 0) return requirement;
    referenced = true;
    const { criterion: _criterion, ...rest } = requirement;
    return { ...rest, criterionRef: `/currentPlanStep/successCriteria/${index}` };
  });
  if (!referenced) return view;
  return { ...view, evaluationContract: { ...contract,
    schema: "agentloop.goalEvaluationContractPrompt/v1", sourceSchema: contract.schema,
    criterionReferenceRoot: "execution_context", requirements } };
}
