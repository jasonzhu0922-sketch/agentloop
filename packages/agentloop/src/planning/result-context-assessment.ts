import type { ModelToolDefinition } from "../runtime/contracts.ts";
import type { StepAssessmentInput, SuccessCriterion } from "./contracts.ts";
import { evaluateArtifactRequirement } from "./evaluation-contract.ts";
import { AppError } from "../shared/errors.ts";
import { deliverySurface, deliveryClaimMatchesCurrentTargetBinding } from "../runtime/canonical-run-state.ts";

/** No independent context state: the canonical active owner must authorize this projection. */
export function assertResultContextBasis(input: StepAssessmentInput): void {
  const state = input.canonicalState, step = state.steps[input.step.id];
  if (state.terminal || ["completed", "failed", "cancelled"].includes(state.phase)
    || state.runId !== input.runId || state.plan?.id !== input.planId || !step
    || !["running", "repairable"].includes(step.status)
    || JSON.stringify([...step.targetIds].sort()) !== JSON.stringify([...input.step.executionBinding.targetIds].sort())
    || step.targetIds.some(id => !state.targets[id]?.ownerStepIds.includes(input.step.id))
    || step.evaluationContractDigest !== input.step.executionBinding.evaluationContract?.digest) {
    throw new AppError("ASSESSMENT_ERROR", "Result assessment must use the active CanonicalRunState Plan/Step and admitted contract", 409,
      { reason: "canonical_assessment_basis_mismatch", runId: state.runId, stateId: state.stateId, revision: state.revision });
  }
}


/** Only missing selections of the current result set are eligible for
 * readback. A pointer authorized for one Result cannot be used on another. */
function pendingReads(resultSet: StepAssessmentInput["resultSet"]) {
  return (resultSet?.entries ?? []).flatMap(entry => entry.availability !== "read_required" ? [] :
    entry.values.filter(value => !value.complete).map(value => ({
      resultId: entry.result.resultId, pointer: value.selection.pointer ?? "",
    })));
}

export function resultContextReadDefinitions(resultSet: StepAssessmentInput["resultSet"], definitions: readonly ModelToolDefinition[]): readonly ModelToolDefinition[] {
  const pending = pendingReads(resultSet);
  if (!pending.length) return [];
  const pointers = [...new Set(pending.map(item => item.pointer).filter(Boolean))];
  return definitions.filter(tool => tool.name === "read_result").map(tool => {
    const { toolCallId, assistantEventSeq, pointer, ...properties } = (tool.inputSchema as any).properties ?? {};
    return { ...tool, description: "Read an exact missing window from the supplied result set. Omit pointer for a root window.",
      inputSchema: { ...tool.inputSchema, required: pending.some(item => !item.pointer) ? ["resultId"] : ["resultId", "pointer"],
        properties: { ...properties, resultId: { type: "string", enum: [...new Set(pending.map(item => item.resultId))] },
          view: { type: "string", enum: ["result"] },
          ...(pointers.length ? { pointer: { type: "string", enum: pointers } } : {}) } },
    };
  });
}

export function resultContextReadAllowed(resultSet: StepAssessmentInput["resultSet"], call: Readonly<{name:string;arguments:unknown}>): boolean {
  if (call.name !== "read_result" || !call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) return false;
  const args = call.arguments as Record<string, unknown>;
  return (args.view === undefined || args.view === "result") && args.toolCallId === undefined && args.assistantEventSeq === undefined
    && pendingReads(resultSet).some(item => item.resultId === args.resultId && item.pointer === (args.pointer ?? ""));
}

function deterministicCheck(input: StepAssessmentInput, criterion: SuccessCriterion) {
  const contract = input.step.executionBinding.evaluationContract;
  return contract === undefined ? undefined : evaluateArtifactRequirement(contract, criterion.id, input.evidence, input.canonicalState);
}

/** IDs remain owned by the admitted contract; positions are local to this request. */
export function resultContextCriteria(input: StepAssessmentInput) {
  return input.step.successCriteria.filter(criterion => criterion.basis?.kind !== "execution_method"
    && ((!['artifact_path', 'artifact_non_empty'].includes(criterion.id) && criterion.verification === 'model_judged')
      || !deterministicCheck(input, criterion)));
}

export function assessmentResultContext(input: StepAssessmentInput) {
  assertResultContextBasis(input);
  const evidence = input.modelEvidence ?? input.evidence;
  const candidate = input.evidence.deliveryCandidate;
  const contract = input.step.executionBinding.evaluationContract;
  return {
    schema: "agentloop.assessmentResultContext/v1",
    canonicalBasis: { stateId: input.canonicalState.stateId, revision: input.canonicalState.revision,
      runId: input.canonicalState.runId, intentId: input.canonicalState.intent.id,
      plan: input.canonicalState.plan, stepId: input.step.id },
    responsibility: {
      ...(input.step.role === "fact_acquisition" && input.step.executionBinding.targetIds.length === 0
        ? { scope: "fact_result", objective: input.step.objective } : { scope: "user_delivery" }),
      provisional: input.canonicalState.planningState?.currentAdmission?.mode === "provisional" },
    semanticRequirements: resultContextCriteria(input).map(criterion => ({
      description: criterion.description, source: criterion.source, basis: criterion.basis,
      verification: criterion.verification,
    })),
    result: { output: evidence.candidateOutput, caveats: candidate?.caveats ?? [],
      deliveries: input.step.executionBinding.targetIds.map(targetId => {
        const target = input.canonicalState.targets[targetId];
        const claim = candidate?.deliveryClaims.find(claim => claim.targetId === targetId);
        return { purpose: target?.purpose, surface: target && deliverySurface(target), kind: target?.kind, format: target?.format,
          association: deliveryClaimMatchesCurrentTargetBinding(target, claim) ? "selected" : "missing",
          artifacts: target?.artifactBindings ?? (target?.artifactBinding ? [target.artifactBinding] : []) };
      }) },
    runtimeChecks: input.step.successCriteria.flatMap(criterion => {
      const check = deterministicCheck(input, criterion);
      return check ? [{ requirement: criterion.description, method: criterion.verification ?? "deterministic", ...check }] : [];
    }),
    observations: {
      resultSet: input.resultSet ?? { schema: "agentloop.assessmentResultSet/v1", coverage: "producer_selected_results", entries: [] },
      priorArtifactInputs: input.priorArtifactInputs,
      verifiedArchives: input.verifiedArchives,
      resultContents: input.resultContents,
      reviewedFiles: input.reviewContents,
      registeredSnapshots: input.artifactFacts?.registeredSnapshots,
    },
    limitations: { semanticReview: "user_requirements_and_material_claims_against_supplied_sources_and_delivery",
      businessSchema: "Only explicit user/application/Skill contracts apply; no inferred schema validation is asserted.",
      content: "References and hashes are not content. Truncated windows establish only their supplied scope. Unknown effects remain unresolved.",
      contractDigest: contract?.digest },
  };
}

/** Only judgments cross the model boundary; recover formal identities from input. */
