import type { StepExecutionBinding, SuccessCriterion } from "../planning/contracts.ts";

/** Prompt-only encoding. Every reference resolves to exact content in this same JSON root. */
export function projectExecutionContractBinding(binding: StepExecutionBinding, criteria: readonly SuccessCriterion[],
  encoding: "inline" | "references" = "inline"): unknown {
  const contract = binding.evaluationContract;
  if (encoding !== "references" || contract === undefined) return binding;
  let referenced = false;
  const requirements = contract.requirements.map(requirement => {
    const exact = JSON.stringify(requirement.criterion);
    const index = criteria.findIndex(criterion => JSON.stringify(criterion) === exact);
    if (index < 0) return requirement;
    referenced = true;
    const { criterion: _criterion, ...rest } = requirement;
    return { ...rest, criterionRef: `/currentPlanStep/successCriteria/${index}` };
  });
  if (!referenced) return binding;
  return { ...binding, evaluationContract: { ...contract,
    schema: "agentloop.goalEvaluationContractPrompt/v1", sourceSchema: contract.schema,
    criterionReferenceRoot: "execution_context", requirements } };
}
