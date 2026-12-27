import { selectedOperations } from "../planning/selected-inputs.ts";
import type { PlanStep } from "../planning/contracts.ts";
import { AppError } from "../shared/errors.ts";
import type { CanonicalRunState } from "./canonical-run-state.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { parseRuntimeResultRef } from "./runtime-result.ts";
import { observationBasis, observationHash, parseRuntimeObservation } from "./observation-identity.ts";

/** The same admitted replacement cannot be used as another attempt just by
 * changing the entrance or minting new Step and Tool call identities. */
export function requireNewRevisionBasis(input: {
  state: CanonicalRunState;
  replacements: readonly PlanStep[];
  events: readonly RuntimeEvent[];
}): string {
  const { state, replacements, events } = input;
  const stepAliases = new Map(replacements.map((step, index) => [step.id, index]));
  const stepRef = (id: string) => stepAliases.get(id) ?? id;
  const graph = replacements.map(step => {
    const binding = step.executionBinding;
    return {
      parent: step.parentId === undefined ? undefined : stepRef(step.parentId),
      dependencies: step.dependencies.map(stepRef).sort(),
      kind: step.kind,
      role: step.role,
      skillIds: [...step.skillIds].sort(),
      method: binding.schema === "agentloop.stepExecutionBinding/v2" ? "at_dispatch" : [...binding.resolvedToolNames].sort(),
      capabilities: [...step.requiredCapabilities].sort(),
      targets: [...binding.targetIds].sort(),
      inputs: binding.inputResultRefs?.map(ref => ref.resultId).sort(),
      files: binding.fileInputIds?.slice().sort(),
      uploads: binding.requiredUploadedSourceIds?.slice().sort(),
      directories: binding.requiredVisibleDirectoryIds?.slice().sort(),
      sources: binding.requiredToolSourceIds?.slice().sort(),
      artifactTargets: binding.artifactTargets,
      contexts: binding.executionContexts,
      checks: step.successCriteria.filter(criterion => criterion.checksRequired || criterion.checks?.length)
        .map(criterion => [criterion.targetId, criterion.checksRequired, criterion.checks?.slice().sort()]),
    };
  });
  const tools = new Set(replacements.flatMap(step => step.executionBinding.resolvedToolNames));
  const results = new Set(replacements.flatMap(step => (step.executionBinding.inputResultRefs ?? []).map(ref => ref.resultId)));
  const capabilities = new Set(replacements.flatMap(step => step.requiredCapabilities));
  const observations = observationBasis(events.flatMap(({ type, data }) => {
    if (type !== "tool.result_committed" || data.resultRef === undefined || data.invocationStatus !== "completed"
      || data.operationStatus !== "succeeded" || data.isError === true) return [];
    const observation = parseRuntimeObservation(data.runtimeObservation);
    if (observation?.integrity !== "verified" || !observation.request) return [];
    // V2 defers concrete Tool selection to dispatch. Its observed capability
    // provides the relevant method identity when the Plan has no Tool names.
    const relevant = typeof data.toolName === "string" && tools.has(data.toolName)
      || capabilities.has(observation.request.capability)
      || results.has(parseRuntimeResultRef(data.resultRef)?.resultId ?? "");
    return relevant ? [{ invocationStatus: "completed", operationStatus: "succeeded", runtimeObservation: observation }] : [];
  }));
  const ownedTargets = new Set(replacements.flatMap(step => step.executionBinding.targetIds));
  const targets = Object.values(state.targets).filter(target => ownedTargets.size === 0 || ownedTargets.has(target.targetId));
  const relatedSteps = new Set([
    ...replacements.flatMap(step => step.dependencies),
    ...state.gaps.filter(gap => gap.status === "open" && (gap.targetId === undefined
      ? gap.stepId !== undefined && state.steps[gap.stepId]?.targetIds.some(id => ownedTargets.has(id))
      : ownedTargets.has(gap.targetId))).flatMap(gap => [gap.stepId, ...(gap.repairStepIds ?? [])]),
    ...targets.flatMap(target => target.ownerStepIds),
  ]);
  const questions = new Set(events.filter(({ type, data }) => type === "human_loop.requested"
    && typeof data.stepId === "string" && relatedSteps.has(data.stepId)).map(({ data }) => data.requestId));
  const answers = events.flatMap(({ type, data }) => type === "human_loop.answered" && questions.has(data.requestId)
    ? [[data.requestId, data.requestRevision, data.value]] : []);
  const uploads = new Set(replacements.flatMap(step => step.executionBinding.requiredUploadedSourceIds ?? []));
  const sourceObligations = selectedOperations(state.intent.turnResolution).filter(item => uploads.has(item.sourceId))
    .map(({ sourceId, kind }) => [sourceId, kind]).sort();
  const revisionBasis = observationHash({ graph, observations, answers, sourceObligations,
    intent: [state.intent.id, state.intent.goalAmendments?.[""]],
    targets: targets.map(target => [target.targetId, target.status, target.temporalScopeVersion,
      state.intent.goalAmendments?.[target.targetId]]).sort() });
  if (events.some(({ type, data }) =>
    (type === "work.transition.applied" || type === "recovery.plan_revision_applied") && data.revisionBasis === revisionBasis)) {
    throw new AppError("PLAN_NOT_ADMITTED", "Identical work graph without new observations; continue current work or explain the missing input", 422,
      { recoveryStage: "revision_progress", revisionBasisUnchanged: true, revisionBasis });
  }
  return revisionBasis;
}
