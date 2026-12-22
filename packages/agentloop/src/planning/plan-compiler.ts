import { dependsOnStep, withoutLegacyRequiredFacts } from "./plan-utils.ts";
import { canonicalTaskGoal } from "../runtime/canonical-run-state.ts";
import { InitialPlanCompilationError } from "./initial-planning.ts";
import { parseHostExecutionContexts } from "./execution-context.ts";
import { expandPlanDraft, type PlanDraftV2Input } from "./plan-draft.ts";
import { planDiagnostic } from "./plan-diagnostics.ts";
import { AppError, badRequest } from "../shared/errors.ts";
import { hasSelectedFile, selectedUploadIds, directoryBinding } from "./selected-inputs.ts";
import { conversationTaskMutatesArtifact } from "../runtime/conversation-task-intent.ts";
import { requireRecord, requireString, requireStringArray } from "../shared/validation.ts";
import { operationProfileCatalogForPlanning, operationProfilesForTaskUnderstanding } from "../runtime/operation-profiles.ts";
import { taskEvidencePolicyForTaskUnderstanding, type TaskEvidencePolicy, type TaskIntentClassification } from "../runtime/task-intent.ts";
import { buildTaskProfile, type PlanTopologyRequirement, type TaskProfile } from "../runtime/dynamic-prompt.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";
import { hasSkillSourceContract } from "../skills/agentloop-metadata.ts";
import type { CaveatPolicy, ConversationTurnResolution, EvidenceContract, EvidenceKind, OutcomeLeafRole, OutcomePlanShape, PlanProposal, PlanStepProposal, PlanningCapability, TaskSpec, SuccessCriterion } from "./contracts.ts";
import { bindRequiredSkillCompanions } from "./admission.ts";
import { WORKSPACE_ARTIFACT_DELIVERY_FACTS, withWorkspaceArtifactDeliveryFacts } from "./artifact-delivery-contract.ts";
import { supportsDirectFileCreation, planningCapabilitiesFromTools } from "./step-execution-binding.ts";
import { selectedTurnResults, parseRuntimeResultRef } from "../runtime/runtime-result.ts";
import { goalCriterionBasis, parseModelCriterionBasis } from "./criterion-basis.ts";
import { EVIDENCE_KINDS } from "./contracts.ts";
import { parseRoundScope, roundSupportTargetIds, validateRoundScope } from "./round-scope.ts";

const EVIDENCE_KIND_VALUES = EVIDENCE_KINDS.filter(kind => kind !== "basic_navigation");

const SOURCE_PROVIDER_EVIDENCE_KINDS = new Set<EvidenceKind>([
  "source_summary",
  "source_urls",
  "schema_summary",
  "record_counts",
  "table_coverage",
  "structured_extraction_artifact",
  "explicit_caveats",
]);

const SOURCE_GROUNDING_EVIDENCE_KINDS = new Set<EvidenceKind>([
  "source_summary",
  "source_urls",
  "schema_summary",
  "record_counts",
  "table_coverage",
  "structured_extraction_artifact",
]);

const ARTIFACT_DELIVERY_EVIDENCE_KIND_VALUES = [
  "artifact_path",
  "artifact_non_empty",
  "artifact_acceptance",
  "artifact_openable",
  "format_matches_request",
] as const satisfies readonly EvidenceKind[];

const SKILL_QA_ONLY_EVIDENCE_KIND_VALUES = [
  "basic_navigation",
] as const satisfies readonly EvidenceKind[];

const CAVEAT_POLICY_VALUES = [
  "none",
  "mark_unverified_facts",
  "strict_fail_on_missing_source",
] as const satisfies readonly CaveatPolicy[];

function planningTaskIntent(task: TaskSpec) {
  return canonicalTaskUnderstanding(task).intent;
}

export function canonicalTaskUnderstanding(task: TaskSpec) {
  return task.canonicalState.intent.understanding;
}

export function canonicalUserInput(task: TaskSpec): string {
  return task.canonicalState.intent.userInput;
}

export function canonicalTurnResolution(task: TaskSpec): ConversationTurnResolution | undefined {
  return task.canonicalState.intent.turnResolution;
}

export function canonicalRequiredToolSourceIds(task: TaskSpec): readonly string[] {
  return task.canonicalState.intent.requiredToolSourceIds;
}

export function planningEvidenceSources(task: TaskSpec, selectedIds: readonly string[] | undefined = selectedUploadIds(canonicalTurnResolution(task))) {
  return selectedIds ? task.sources?.filter(source => selectedIds.includes(source.id)) : task.sources;
}

export function planningTaskProfile(task: TaskSpec): TaskProfile {
  const taskIntent = planningTaskIntent(task);
  const priorArtifactTransformation = transformsSelectedFile(task);
  const operationProfiles = relevantOperationProfiles(task);
  const operationProfileIds = new Set(operationProfiles.map((profile) => profile.id));
  const artifactKind = taskIntent.artifactKind;
  const uploadedArtifactTransformation = isUploadedArtifactTransformationTask(task, taskIntent);
  const sourceNeed = taskIntent.sourceNeed === "none"
    && (planningEvidenceSources(task)?.length ?? 0) > 0
    && task.responseOnly !== true
    && !uploadedArtifactTransformation
    && !priorArtifactTransformation
    ? "source_grounded"
    : taskIntent.sourceNeed;
  const recovery = task.planningPurpose === "replan" || task.conversationWorkingSet?.failedBoundaries.length
    || task.conversationWorkingSet?.activeGoal?.unfinished === true;
  const dataAnalysisSourceTask = !priorArtifactTransformation
    && operationProfileIds.has("data_analysis")
    && (
      taskHasVisibleDataSource(task)
      || hasReadyInput(task)
      || planningCapabilitiesForTask(task).some(capability => capability.sourceKinds.some(kind => kind === "database" || kind === "dataset"))
      || (task.selectedSkillRoles ?? []).some(({ skillId }) => task.availableSkills.some(skill =>
        skill.id === skillId && skill.agentLoop?.sourceKinds.some(kind => kind === "database" || kind === "dataset")
      ))
    );
  const planShape = recovery
    ? "recovery_patch"
    : uploadedArtifactTransformation || priorArtifactTransformation
      ? "single_leaf"
      : dataAnalysisSourceTask
        ? "fact_then_produce"
        : "single_leaf";
  const planTopology = requiredPlanTopologyForTask(
    planShape,
    taskIntent.deliverySurface,
    dataAnalysisSourceTask,
  );
  return buildTaskProfile({
    phase: "planning",
    intent: recovery ? "recover" : "execute",
    operations: operationProfiles,
    practices: canonicalTaskUnderstanding(task).practiceProfiles,
    evidenceProfile: sourceNeed === "none"
      ? "deterministic"
      : sourceNeed === "strict_user_source"
        ? "risk_sensitive"
        : sourceNeed,
    riskProfile: inferRiskProfile(task.availableToolNames),
    planShape,
    ...(planTopology === undefined ? {} : { planTopology }),
    artifactKind,
    artifactAction: taskIntent.artifactAction,
    sourceNeed,
    researchPolicy: operationProfileIds.has("web_research") ? taskIntent.researchPolicy : undefined,
    deliverySurface: taskIntent.deliverySurface,
    skillBound: task.availableSkills.length > 0,
    responseOnly: task.responseOnly === true,
  });
}

/** Derives typed structural obligations from resolved task semantics. */
function requiredPlanTopologyForTask(
  planShape: TaskProfile["planShape"],
  deliverySurface: TaskProfile["deliverySurface"],
  dataAnalysisSourceTask: boolean,
): PlanTopologyRequirement | undefined {
  if (
    !dataAnalysisSourceTask
    || planShape !== "fact_then_produce"
    || deliverySurface !== "conversation"
  ) return undefined;
  return {
    schema: "agentloop.planTopology/v1",
    shape: "fact_then_produce",
    requiredLeafRoles: ["fact_acquisition", "deliver"],
    requiredDependencies: [{ predecessorRole: "fact_acquisition", successorRole: "deliver" }],
  };
}

function taskHasVisibleDataSource(task: TaskSpec): boolean {
  return (task.visibleDirectories?.length ?? 0) > 0
    && task.availableToolNames.some((name) =>
      name === "visible_index_directory"
      || name === "visible_extract_tables"
      || name === "visible_read_files"
      || name === "visible_find_files"
    );
}

/** User-selected uploads are input facts. Their names and encodings do not
 * decide the operation or whether the user requested a transformation. */
function hasReadyInput(task: TaskSpec): boolean {
  const selected = selectedUploadIds(canonicalTurnResolution(task));
  return task.sources?.some(source => source.status === "ready" && (!selected || selected.includes(source.id))) === true;
}

/**
 * An uploaded artifact can be either evidence for a new deliverable or the
 * native work product being transformed. Only the first case needs a durable
 * fact-acquisition boundary. The latter stays under the format Skill that can
 * inspect and modify the original bytes without reducing them to prose first.
 */
function isUploadedArtifactTransformationTask(
  task: TaskSpec,
  taskIntent: TaskIntentClassification,
): boolean {
  if (
    taskIntent.deliverySurface !== "workspace_artifact"
    || taskIntent.sourceNeed !== "none"
    || !task.availableToolNames.includes("materialize_source_file")
  ) return false;
  const transformOperation = canonicalTaskUnderstanding(task).operation === "transform_artifact";
  if (!transformOperation && taskIntent.artifactAction !== "modify" && taskIntent.artifactAction !== "transform") return false;
  return hasReadyInput(task);
}

function transformsSelectedFile(task: TaskSpec): boolean {
  const turn = canonicalTurnResolution(task);
  return turn?.evidenceDemand === "none" && hasSelectedFile(turn) && conversationTaskMutatesArtifact(turn.taskIntent);
}

export function nativePrimaryBuilderSkillIds(
  task: TaskSpec,
  artifactKind: NonNullable<TaskProfile["artifactKind"]>,
): string[] {
  if (artifactKind === "none") {
    const available = new Set(task.availableSkills.map((skill) => skill.id));
    return (task.selectedSkillRoles ?? [])
      .filter((selection) => selection.role === "primary_builder" && available.has(selection.skillId))
      .map((selection) => selection.skillId);
  }
  return task.availableSkills
    .filter((skill) =>
      skill.agentLoop?.roles.includes("primary_builder") === true
      && skill.agentLoop.artifactKinds.includes(artifactKind)
    )
    .map((skill) => skill.id);
}

function inferRiskProfile(toolNames: readonly string[]): NonNullable<TaskProfile["riskProfile"]> {
  if (toolNames.some((name) => /(?:email|send|publish|deploy|payment|delete|remove|dangerous)/iu.test(name))) {
    return "external_side_effect";
  }
  if (toolNames.some((name) => /(?:web|http|fetch|search|browser|network)/iu.test(name))) {
    return "external_network";
  }
  if (toolNames.some((name) => /(?:write|create|patch|edit|run|command|save|export)/iu.test(name))) {
    return "workspace_write";
  }
  if (toolNames.some((name) => /(?:read|list|inspect|find|search)/iu.test(name))) return "read_only";
  return "no_tool";
}

export function directDeliveryMethods(task: TaskSpec) {
  const methods = new Map<string, "conversation_delivery" | "workspace_artifact_write">();
  const understanding = canonicalTaskUnderstanding(task);
  const turn = canonicalTurnResolution(task);
  // A recommended workflow with an acquisition/evidence contract leaves a
  // genuine method choice. Resolver input availability does not settle it.
  // Requiring the choice does not require using that Skill: generic methods
  // remain available. Old v1 drafts keep their existing compilation path.
  const candidates = new Set(task.selectedSkillRoles?.filter(selection =>
    selection.role === "primary_builder" || selection.role === "source_provider").map(selection => selection.skillId)
    ?? task.availableSkills.map(skill => skill.id));
  if (task.availableSkills.some(skill => candidates.has(skill.id) && hasSkillSourceContract(skill.agentLoop))) return methods;
  // Missing legacy method requirements are unknown. Only offer the shorthand
  // when the resolver has settled the active input and required-method choices.
  if (turn?.requiredCapabilityReferences?.length !== 0 || turn.mode === "clarify" || hasSelectedFile(turn) || selectedTurnResults(turn).length || turn.scopeChanges?.length
    || turn.evidenceStrategy !== "none" || directoryBinding(turn).mode !== "none" || canonicalRequiredToolSourceIds(task).length
    || understanding.intent.sourceNeed !== "none" || !["answer", "create_artifact"].includes(understanding.operation)
    || understanding.workflow.some(stage => stage !== "produce" && stage !== "deliver")
    || task.roundResultBindings?.length || task.priorRoundResult) return methods;

  const available = new Set(planningCapabilitiesForTask(task).map(capability => capability.id));
  for (const target of understanding.deliverables ?? []) {
    const current = task.canonicalState.targets[target.targetId];
    if (current?.status !== "open" || current.surface !== target.surface
      || (task.targetScopeIds && !task.targetScopeIds.includes(target.targetId))) continue;
    if (target.surface === "conversation" && target.action === "none" && available.has("conversation_delivery")) {
      methods.set(target.targetId, "conversation_delivery");
    }
    if (target.surface === "workspace_artifact" && target.action === "create" && available.has("workspace_artifact_write")
      && supportsDirectFileCreation(task.availableTools ?? [])) {
      methods.set(target.targetId, "workspace_artifact_write");
    }
  }
  return methods;
}

export function planningCapabilitiesForTask(task: TaskSpec): readonly PlanningCapability[] {
  return (task.availableCapabilities
    ?? planningCapabilitiesFromTools(task.availableTools ?? [], task.sources))
    .filter(capability => capability.id !== "authorized_tool_use");
}

export function relevantOperationProfiles(task: TaskSpec): ReturnType<typeof operationProfileCatalogForPlanning> {
  return operationProfilesForTaskUnderstanding(canonicalTaskUnderstanding(task));
}

export function conversationResultInputs(task: TaskSpec) {
  const turn = canonicalTurnResolution(task);
  if (turn?.evidenceDemand !== "none") return [];
  return selectedTurnResults(turn).flatMap(ref =>
    task.conversationWorkingSet?.resultCards?.filter(item => item.result.resultId === ref.resultId) ?? []);
}

function roundScopeProposal(value: unknown): Pick<PlanProposal, "roundScope"> {
  const roundScope = parseRoundScope(value);
  return roundScope === undefined ? {} : { roundScope };
}

export function nativeTransformationPlanShapes(task: TaskSpec): OutcomePlanShape[] {
  const outputCount = Object.values(task.canonicalState.targets)
    .filter(target => target.surface === "workspace_artifact" && (task.targetScopeIds === undefined || task.targetScopeIds.includes(target.targetId)))
    .reduce((total, target) => total + target.expectedCount, 0);
  return ["single_leaf", ...(outputCount > 1 ? ["multi_deliverable" as const] : []), "recovery_patch"];
}

function assertInitialOutcomePlanShape(proposal: PlanProposal, task: TaskSpec): void {
  const taskIntent = planningTaskIntent(task);
  const scope = validateRoundScope(proposal, task.canonicalState, task.targetScopeIds, task.planAdmissionPolicy);
  if (scope?.kind === "exploration") {
    if (task.planAdmissionPolicy !== "progressive-v1") throw new AppError("PLANNING_ERROR", "Progressive exploration is disabled by Runtime policy", 422);
    return;
  }
  if (scope?.kind === "prerequisite") {
    if (task.responseOnly === true || conversationResultInputs(task).length > 0
      || isUploadedArtifactTransformationTask(task, taskIntent) || transformsSelectedFile(task)) {
      throw new AppError("PLANNING_ERROR", "This task consumes a bound result or edits an existing artifact; a research-only Round cannot replace that work", 422);
    }
    return;
  }
  if (scope === undefined) assertRequiredPlanTopology(proposal, planningTaskProfile(task).planTopology);
  const turn = task.canonicalState.intent.turnResolution;
  const priorResultMaterialization = conversationResultInputs(task).length > 0
    && !turn?.scopeChanges?.length && !selectedUploadIds(turn)?.length
    && (!turn || turn.evidenceDemand === "none")
    && taskIntent.deliverySurface === "workspace_artifact";
  if (priorResultMaterialization && proposal.steps.some((step) => step.role === "fact_acquisition")) {
    throw new AppError(
      "PLANNING_ERROR",
      "A workspace artifact derived from a bound prior Runtime Result must materialize that formal input in its producer leaf; do not add fact acquisition unless the current user request requires refresh or verification",
      422, { reason: "bound_result_reacquisition" },
    );
  }
  if (
    taskIntent.deliverySurface === "workspace_artifact"
    && (scope === undefined || scope.targetIds.some(id => task.canonicalState.targets[id]?.surface === "workspace_artifact"))
    && proposal.steps.every((step) => !stepCanProduceObservableArtifact(step))
  ) {
    throw new AppError(
      "PLANNING_ERROR",
      "OutcomePlan turns a requested workspace artifact into a text-only delivery; include an artifact-producing leaf with observable artifact evidence",
      422,
      { artifactKind: taskIntent.artifactKind, deliverySurface: taskIntent.deliverySurface },
    );
  }
  const uploadedArtifactTransformation = isUploadedArtifactTransformationTask(task, taskIntent);
  if (uploadedArtifactTransformation || transformsSelectedFile(task)) {
    const primaryBuilderSkillIds = nativePrimaryBuilderSkillIds(task, taskIntent.artifactKind);
    const onlyStep = proposal.steps[0];
    // A continuation after a failed artifact Run may legitimately be a
    // recovery patch. It still has the same non-splittable ownership boundary:
    // one primary builder leaf owns the original file through acceptance.
    const hasSingleNativeTransformationBoundary = proposal.shape !== undefined
      && nativeTransformationPlanShapes(task).includes(proposal.shape);
    const ownsNativeTransformation = primaryBuilderSkillIds.length === 0
      || primaryBuilderSkillIds.some((skillId) =>
        onlyStep?.skillIds.includes(skillId) === true
        && proposal.selectedSkillRoles?.some((selection) =>
          selection.skillId === skillId && selection.role === "primary_builder"
        ) === true
      );
    if (!ownsNativeTransformation) {
      throw new AppError(
        "PLANNING_ERROR",
        `An artifact transformation must bind its native primary-builder Skill in the producer leaf.execution.bindings; eligible primary-builder Skills: ${primaryBuilderSkillIds.join(", ")}`,
        422,
        { planningContract: "native_transformation_skill_binding", eligibleSkillIds: primaryBuilderSkillIds,
          artifactKind: taskIntent.artifactKind, deliverySurface: taskIntent.deliverySurface },
      );
    }
    if (
      !hasSingleNativeTransformationBoundary
      || proposal.steps.length !== 1
      || onlyStep?.role === "fact_acquisition"
    ) {
      throw new AppError(
        "PLANNING_ERROR",
        uploadedArtifactTransformation
          ? `An uploaded artifact transformation must use one primary-builder leaf that owns original-file materialization, native-format work, and final acceptance; do not create a generic fact-acquisition/source-summary leaf; eligible primary-builder Skills: ${primaryBuilderSkillIds.join(", ")}`
          : "An artifact transformation must use one primary-builder leaf that owns the target file, native-format work, and final acceptance; do not create a generic fact-acquisition/source-summary leaf",
        422,
        { planningContract: "native_transformation_boundary", shape: proposal.shape, leafCount: proposal.steps.length,
          artifactKind: taskIntent.artifactKind, deliverySurface: taskIntent.deliverySurface },
      );
    }
  }
  if (isEmptyConversationWorkspace(task) && !explicitWorkspaceInspectionRequested(canonicalUserInput(task))) {
    const inspectionStep = proposal.steps.find((step) => isWorkspaceInspectionStep(step));
    if (inspectionStep !== undefined) {
      throw new AppError(
        "PLANNING_ERROR",
        `Step ${inspectionStep.id} turns empty workspace context intake into Plan work; use planning.workspaceFacts/v1 and plan the requested outcome directly`,
        422,
      );
    }
  }
  const recoveryPlan = proposal.shape === "recovery_patch";
  if (!recoveryPlan && proposal.steps.some((step) => step.role === "repair")) {
    throw new AppError(
      "PLANNING_ERROR",
      "Initial OutcomePlan cannot contain repair leaves unless TaskProfile.planShape is recovery_patch",
      422,
    );
  }
}

/** Validates server-owned role/dependency shape without inspecting domain content. */
function assertRequiredPlanTopology(
  proposal: PlanProposal,
  topology: PlanTopologyRequirement | undefined,
): void {
  if (topology === undefined) return;
  const missingRoles = topology.requiredLeafRoles.filter((role) => !proposal.steps.some((step) => step.role === role));
  const missingDependencies = topology.requiredDependencies.filter(({ predecessorRole, successorRole }) => {
    const predecessors = proposal.steps.filter((step) => step.role === predecessorRole);
    const successors = proposal.steps.filter((step) => step.role === successorRole);
    return !successors.some((successor) => predecessors.some((predecessor) =>
      stepDependsOn(successor, predecessor.id, proposal.steps),
    ));
  });
  if (proposal.shape === topology.shape && missingRoles.length === 0 && missingDependencies.length === 0) return;
  throw new AppError(
    "PLANNING_ERROR",
    `OutcomePlan violates required plan topology: ${JSON.stringify({
      receivedShape: proposal.shape,
      missingRoles,
      missingDependencies,
      required: topology,
    })}`,
    422,
    { planningTopology: { receivedShape: proposal.shape, missingRoles, missingDependencies, required: topology } },
  );
}

function stepDependsOn(
  step: PlanStepProposal,
  ancestorId: string,
  allSteps: readonly PlanStepProposal[],
  seen = new Set<string>(),
): boolean {
  if (step.dependencies.includes(ancestorId)) return true;
  for (const dependencyId of step.dependencies) {
    if (seen.has(dependencyId)) continue;
    seen.add(dependencyId);
    const dependency = allSteps.find((candidate) => candidate.id === dependencyId);
    if (dependency !== undefined && stepDependsOn(dependency, ancestorId, allSteps, seen)) return true;
  }
  return false;
}

function stepCanProduceObservableArtifact(step: PlanStepProposal): boolean {
  // An omitted contract is still allowed for legacy/custom planners; Runtime
  // observes the resulting file evidence. Legacy Skill-bound planners also
  // use the bound Skill as the execution signal and receive the Runtime-owned
  // artifact contract during normalization. delivery_receipt is an audit
  // record, not a semantic assertion that the step is text-only. An explicit
  // non-artifact contract (for example, a HIL direction/caveat contract),
  // however, is a semantic claim that this terminal step does not deliver the
  // requested workspace artifact.
  const semanticEvidenceKinds = step.evidenceContract?.requiredKinds.filter((kind) =>
    kind !== "delivery_receipt" && kind !== "basic_navigation",
  ) ?? [];
  if (
    semanticEvidenceKinds.length === 0
    && (step.requiredCapabilities.includes("workspace_artifact_write") || step.skillIds.length > 0)
  ) return true;
  return step.evidenceContract?.requiredKinds.some((kind) =>
    kind === "artifact_path"
    || kind === "artifact_non_empty"
    || kind === "artifact_acceptance"
    || kind === "artifact_openable"
    || kind === "format_matches_request"
  ) === true;
}

function normalizeOutcomePlanProposal(proposal: PlanProposal, task: TaskSpec): PlanProposal {
  const taskProfile = planningTaskProfile(task);
  const terminalStepIds = terminalLeafStepIds(proposal.steps);
  const oneLeaf = proposal.steps.filter(step => (step.kind ?? "leaf") === "leaf").length === 1;
  const normalizedSteps: PlanStepProposal[] = proposal.steps.map((step) => {
    const sourceMaterializationNormalized = normalizeUploadedSourceTransformationStep(
      step, oneLeaf,
      terminalStepIds,
      taskProfile,
      task,
    );
    const semanticEvidenceNormalized = normalizeModelEvidenceGates(sourceMaterializationNormalized, task);
    const sourcePolicyNormalized = normalizeProgressiveSourceContract(semanticEvidenceNormalized, taskProfile, task);
    if (proposal.roundScope?.kind === "prerequisite" || proposal.roundScope?.kind === "exploration") {
      return normalizeResultSuccessCriteria(sourcePolicyNormalized, task, taskProfile);
    }
    const deliveryNormalized = normalizeConversationOnlyTerminalStep(sourcePolicyNormalized, terminalStepIds, taskProfile, task);
    const artifactNormalized = normalizeWorkspaceArtifactTerminalStep(deliveryNormalized, terminalStepIds, taskProfile);
    return normalizeResultSuccessCriteria(artifactNormalized, task, taskProfile);
  });
  return {
    ...proposal,
    steps: normalizedSteps
      .map((step) => normalizeSkillIdentityResourceBindings(step, task))
      .map((step) => normalizeInheritedToolSourceConstraints(step, normalizedSteps, task))
      .map((step) => normalizeBoundResultToolSourceConstraints(step, task)),
  };
}

/**
 * Evidence contracts direct execution and preserve provenance.  Assessment,
 * however, owns the delivered result: a receipt label such as source_summary
 * or explicit_caveats must never become a surrogate success criterion.
 */
function normalizeResultSuccessCriteria(
  step: PlanStepProposal,
  task: TaskSpec,
  taskProfile: TaskProfile,
): PlanStepProposal {
  const coreCriteria = step.successCriteria
    .filter((criterion) => !isExecutionEvidenceKind(criterion.id))
    .filter((criterion) => criterion.id !== "requested_goal")
    .filter((criterion) => criterion.id.startsWith("result_requirement:") || !isUnrequestedOptionalEnhancementCriterion(criterion.description, canonicalUserInput(task)));
  const successCriteria = coreCriteria.length > 0
    ? coreCriteria
    : [{
      id: `${step.id}-core-result`,
      description: coreSuccessCriterionDescription(step, task),
      source: "planner" as const,
    }];
  if (step.role !== "fact_acquisition"
    && (step.targetIds ?? []).length > 0) {
    successCriteria.push({
      id: "requested_goal",
      description: `For this leaf's owned delivery targets, fulfill the current goal: ${JSON.stringify(canonicalTaskGoal(task.canonicalState.intent))}. Preserve its requested properties, facts, concepts, scope and time. Resolver/Plan paraphrases, source fields and Skill output templates cannot authorize substitution or narrowing. A caveat about an unfulfilled requirement records a remaining gap and does not satisfy that requirement.`,
      source: "task" as const,
    });
  }
  return {
    ...step,
    successCriteria: successCriteria.map((criterion) => ({
      ...criterion,
      basis: criterion.basis ?? goalCriterionBasis(task.canonicalState, step.targetIds ?? [],
        criterion.source === "task" ? "user_requirement" : "necessary_condition",
        `This leaf must produce a result that fulfills the original request: ${coreSuccessCriterionDescription(step, task)}`),
      blocking: criterion.blocking ?? criterionBlockingByGoal(criterion.id, step, task, taskProfile),
      verification: criterion.verification ?? ((EVIDENCE_KINDS as readonly string[]).includes(criterion.id)
        ? "deterministic" as const : "model_judged" as const),
    })),
  };
}

function isExecutionEvidenceKind(kind: string): boolean {
  return kind === "source_summary"
    || kind === "source_urls"
    || kind === "schema_summary"
    || kind === "record_counts"
    || kind === "table_coverage"
    || kind === "structured_extraction_artifact"
    || kind === "explicit_caveats"
    || kind === "basic_navigation";
}

/**
 * Source constraints belong to the leaf that acquires evidence. Low-reasoning
 * planners often copy an upstream source constraint onto a dependent delivery
 * leaf even though it has no source capability or source evidence obligation.
 * Remove only that inherited duplicate; an independent source use remains
 * explicit and must still resolve to a Tool.
 */
function normalizeInheritedToolSourceConstraints(
  step: PlanStepProposal,
  allSteps: readonly PlanStepProposal[],
  task: TaskSpec,
): PlanStepProposal {
  const constrained = step.sourceConstraint?.requiredToolSourceIds ?? [];
  if (constrained.length === 0 || step.dependencies.length === 0 || step.role === "fact_acquisition") return step;
  if (stepRequiresSourceEvidence(step)) return step;
  if (constrained.some((sourceId) => stepRequiresToolCapability(step, sourceId, task))) return step;
  const byId = new Map(allSteps.map((candidate) => [candidate.id, candidate]));
  const inherited = inheritedToolSourceIds(step.dependencies, byId);
  const remaining = constrained.filter((sourceId) => !inherited.has(sourceId));
  if (remaining.length === constrained.length) return step;
  const sourceConstraint = {
    ...(remaining.length === 0 ? {} : { requiredToolSourceIds: remaining }),
    ...(step.sourceConstraint?.requiredUploadedSourceIds === undefined ? {} : { requiredUploadedSourceIds: step.sourceConstraint.requiredUploadedSourceIds }),
    ...(step.sourceConstraint?.requiredVisibleDirectoryIds === undefined ? {} : { requiredVisibleDirectoryIds: step.sourceConstraint.requiredVisibleDirectoryIds }),
  };
  return {
    ...step,
    ...(Object.keys(sourceConstraint).length === 0 ? { sourceConstraint: undefined } : { sourceConstraint }),
  };
}

function inheritedToolSourceIds(
  dependencyIds: readonly string[],
  byId: ReadonlyMap<string, PlanStepProposal>,
): ReadonlySet<string> {
  const sources = new Set<string>();
  const visited = new Set<string>();
  const visit = (stepId: string): void => {
    if (visited.has(stepId)) return;
    visited.add(stepId);
    const step = byId.get(stepId);
    if (step === undefined) return;
    for (const sourceId of step.sourceConstraint?.requiredToolSourceIds ?? []) sources.add(sourceId);
    for (const dependency of step.dependencies) visit(dependency);
  };
  for (const dependency of dependencyIds) visit(dependency);
  return sources;
}

/**
 * A bound prior Result is a formal input, not a request to re-run the Source
 * that originally produced it. A Planner can nevertheless copy a historical
 * ToolSource name into a standalone producer leaf. Remove only ToolSources
 * that have no current semantic use; explicit source evidence, a capability
 * owned by that source, and a user-required source remain binding.
 */
function normalizeBoundResultToolSourceConstraints(
  step: PlanStepProposal,
  task: TaskSpec,
): PlanStepProposal {
  const constrained = step.sourceConstraint?.requiredToolSourceIds ?? [];
  if (constrained.length === 0 || step.role !== "produce" || !conversationResultInputs(task).length) return step;
  if (stepRequiresSourceEvidence(step)) return step;
  const explicitlyRequired = new Set(canonicalRequiredToolSourceIds(task));
  const remaining = constrained.filter((sourceId) =>
    explicitlyRequired.has(sourceId) || stepRequiresToolCapability(step, sourceId, task),
  );
  if (remaining.length === constrained.length) return step;
  const sourceConstraint = {
    ...(remaining.length === 0 ? {} : { requiredToolSourceIds: remaining }),
    ...(step.sourceConstraint?.requiredUploadedSourceIds === undefined ? {} : { requiredUploadedSourceIds: step.sourceConstraint.requiredUploadedSourceIds }),
    ...(step.sourceConstraint?.requiredVisibleDirectoryIds === undefined ? {} : { requiredVisibleDirectoryIds: step.sourceConstraint.requiredVisibleDirectoryIds }),
  };
  return {
    ...step,
    ...(Object.keys(sourceConstraint).length === 0 ? { sourceConstraint: undefined } : { sourceConstraint }),
  };
}

function stepRequiresSourceEvidence(step: PlanStepProposal): boolean {
  const sourceEvidenceKinds = new Set<EvidenceKind>([
    "source_summary", "source_urls", "schema_summary", "record_counts", "table_coverage",
    "structured_extraction_artifact",
  ]);
  return step.evidenceContract?.requiredKinds.some((kind) => sourceEvidenceKinds.has(kind)) === true;
}

function stepRequiresToolCapability(
  step: PlanStepProposal,
  sourceId: string,
  task: TaskSpec,
): boolean {
  const declaredCapabilityIds = new Set([
    ...(task.availableTools ?? [])
      .filter((tool) => tool.source?.id === sourceId)
      .flatMap((tool) => tool.capabilities?.map((capability) => capability.id) ?? []),
    ...(task.availableCapabilities ?? [])
      .filter((capability) => capability.sourceIds?.includes(sourceId) === true)
      .map((capability) => capability.id),
  ]);
  return step.requiredCapabilities.some((capability) => declaredCapabilityIds.has(capability));
}

/**
 * Evidence kinds describe useful observations; only goal-critical observations
 * should block completion. Keep this decision at Plan normalization so the
 * same explicit blocking policy is persisted for execution and assessment.
 */
function criterionBlockingByGoal(
  kind: string,
  step: PlanStepProposal,
  task: TaskSpec,
  taskProfile: TaskProfile,
): boolean {
  if (kind === "explicit_caveats") return false;
  if (kind === "artifact_acceptance" || kind === "artifact_openable" || kind === "format_matches_request") {
    return explicitStrictQualityRequested(canonicalUserInput(task));
  }
  return true;
}

/**
 * A Skill's human name is not a ToolSource identity.  Low-reasoning models
 * often copy a source-provider Skill name (for example `aihot`) into the
 * resource binding after reading a description that mentions that Skill's
 * API.  Remove only that invalid cross-namespace binding when the Host has
 * not registered the same string as a real ToolSource; the Skill/provider
 * capability remains bound through `skillIds` and `requiredCapabilities`.
 */
function normalizeSkillIdentityResourceBindings(
  step: PlanStepProposal,
  task: TaskSpec,
): PlanStepProposal {
  const constraint = step.sourceConstraint;
  if (constraint?.requiredToolSourceIds === undefined || constraint.requiredToolSourceIds.length === 0) return step;
  const registeredToolSources = new Set((task.availableTools ?? [])
    .flatMap((tool) => tool.source === undefined ? [] : [tool.source.id]));
  const skillByName = new Map<string, PrivateSkill>(task.availableSkills.map((skill) => [skill.name, skill]));
  const boundSkillIds = new Set(step.skillIds);
  const invalidSkillBindings = new Set(
    constraint.requiredToolSourceIds.filter((id) => {
      if (registeredToolSources.has(id)) return false;
      // Preserve the explicit Skill-ID path for Admission diagnostics. The
      // low-reasoning failure this repair targets is the human Skill *name*
      // copied from prose into a ToolSource field.
      const skill = skillByName.get(id);
      return skill !== undefined && boundSkillIds.has(skill.id);
    }),
  );
  if (invalidSkillBindings.size === 0) return step;
  const requiredToolSourceIds = constraint.requiredToolSourceIds.filter((id) => !invalidSkillBindings.has(id));
  const sourceConstraint = {
    ...(requiredToolSourceIds.length === 0 ? {} : { requiredToolSourceIds }),
    ...(constraint.requiredUploadedSourceIds === undefined ? {} : { requiredUploadedSourceIds: constraint.requiredUploadedSourceIds }),
    ...(constraint.requiredVisibleDirectoryIds === undefined ? {} : { requiredVisibleDirectoryIds: constraint.requiredVisibleDirectoryIds }),
  };
  return {
    ...step,
    ...(Object.keys(sourceConstraint).length === 0 ? { sourceConstraint: undefined } : { sourceConstraint }),
  };
}

/**
 * Uploaded-source summaries preserve content semantics, but file transforms
 * need the immutable original bytes. Bind the generic materialization
 * capability to the terminal producer instead of exposing server storage
 * paths or relying on the model to rediscover an inaccessible upload root.
 */
function normalizeUploadedSourceTransformationStep(
  step: PlanStepProposal, oneLeaf: boolean,
  terminalStepIds: ReadonlySet<string>,
  taskProfile: TaskProfile,
  task: TaskSpec,
): PlanStepProposal {
  if (
    taskProfile.deliverySurface !== "workspace_artifact"
    || !terminalStepIds.has(step.id)
    || step.role === "fact_acquisition"
    || !task.availableToolNames.includes("materialize_source_file")
  ) return step;
  const taskIntent = planningTaskIntent(task);
  if (!isUploadedArtifactTransformationTask(task, taskIntent)) return step;
  const boundSourceIds = step.sourceConstraint?.requiredUploadedSourceIds ?? (oneLeaf && !task.planningPurpose
    ? (planningEvidenceSources(task) ?? []).filter(source => source.status === "ready").map(source => source.id) : []);
  if (boundSourceIds.length === 0) return step;
  return {
    ...step,
    requiredCapabilities: uniquePlannerStrings([
      ...step.requiredCapabilities,
      "uploaded_source_materialization",
    ]),
    sourceConstraint: {
      ...step.sourceConstraint,
      requiredUploadedSourceIds: uniquePlannerStrings(boundSourceIds),
    },
  };
}

/**
 * A user-requested file cannot converge through prose. Apply only the shared
 * physical delivery floor, independent of verifier availability. Explicit
 * task/Skill checks are preserved; format/content remain in canonical targets.
 */
function normalizeWorkspaceArtifactTerminalStep(
  step: PlanStepProposal,
  terminalStepIds: ReadonlySet<string>,
  taskProfile: TaskProfile,
): PlanStepProposal {
  if (
    taskProfile.deliverySurface !== "workspace_artifact"
    || taskProfile.artifactKind === undefined
    || taskProfile.artifactKind === "none"
    || !terminalStepIds.has(step.id)
    || step.role === "fact_acquisition"
  ) return step;
  const evidenceContract = withWorkspaceArtifactDeliveryFacts(step.evidenceContract);
  const existingCriteria = new Map(step.successCriteria.map((criterion) => [criterion.id, criterion]));
  for (const kind of WORKSPACE_ARTIFACT_DELIVERY_FACTS) {
    if (!existingCriteria.has(kind)) {
      existingCriteria.set(kind, {
        id: kind,
        description: evidenceCriterionDescription(kind, "none"),
        source: "planner",
      });
    }
  }
  return {
    ...step,
    evidenceContract,
    successCriteria: [...existingCriteria.values()],
  };
}

/**
 * Lookup-lite web research is progressively deliverable from traceable
 * discovery metadata plus explicit caveats. Source-grounded work still reads
 * source content, but an inaccessible official source never becomes blocking;
 * only Runtime-owned strict_user_source may require official evidence.
 */
function normalizeProgressiveSourceContract(
  step: PlanStepProposal,
  taskProfile: TaskProfile,
  task: TaskSpec,
): PlanStepProposal {
  const contract = step.evidenceContract;
  if (contract === undefined || taskProfile.sourceNeed === "strict_user_source") return step;
  const providerEvidence: ReadonlySet<EvidenceKind> = new Set<EvidenceKind>(task.availableSkills
    .filter((skill) => step.skillIds.includes(skill.id) && hasSkillSourceContract(skill.agentLoop))
    .flatMap((skill) => skill.agentLoop?.producesEvidenceKinds ?? []));
  const discoveryCanSupportBoundedDelivery = taskProfile.sourceNeed === "lookup_lite"
    && taskProfile.deliverySurface === "conversation"
    && taskProfile.operations.some((operation) => operation.id === "web_research")
    && contract.requiredKinds.includes("source_urls");
  let requiredKinds = discoveryCanSupportBoundedDelivery
    ? contract.requiredKinds.filter((kind) => kind !== "source_summary")
    : contract.requiredKinds;
  // A declared source-provider owns its receipt interface. For non-strict
  // work, keep only source evidence it can emit and retain one real grounding
  // kind. A generic web profile must not turn a database read into an
  // impossible source_urls contract.
  if (providerEvidence.size > 0) {
    requiredKinds = requiredKinds.filter((kind) =>
      !SOURCE_PROVIDER_EVIDENCE_KINDS.has(kind) || providerEvidence.has(kind),
    );
    if (!requiredKinds.some((kind) => SOURCE_GROUNDING_EVIDENCE_KINDS.has(kind))) {
      const groundingKind = [...SOURCE_GROUNDING_EVIDENCE_KINDS].find((kind) => providerEvidence.has(kind));
      if (groundingKind !== undefined) requiredKinds = [groundingKind, ...requiredKinds];
    }
  }
  const caveatPolicy = contract.caveatPolicy === "strict_fail_on_missing_source"
    ? "mark_unverified_facts"
    : contract.caveatPolicy;
  const contractKindsUnchanged = requiredKinds.length === contract.requiredKinds.length
    && requiredKinds.every((kind, index) => kind === contract.requiredKinds[index]);
  if (contractKindsUnchanged && caveatPolicy === contract.caveatPolicy) return step;
  const required: ReadonlySet<EvidenceKind> = new Set<EvidenceKind>(requiredKinds);
  return {
    ...step,
    evidenceContract: {
      ...contract,
      requiredKinds,
      caveatPolicy,
    },
    successCriteria: [
      ...step.successCriteria.filter((criterion) =>
        !SOURCE_PROVIDER_EVIDENCE_KINDS.has(criterion.id as EvidenceKind) || required.has(criterion.id as EvidenceKind),
      ),
      ...requiredKinds
        .filter((kind) => !step.successCriteria.some((criterion) => criterion.id === kind))
        .map((kind) => ({
          id: kind,
          description: evidenceCriterionDescription(kind, caveatPolicy),
          source: "planner" as const,
        })),
    ],
  };
}

/**
 * Model-proposed evidence gates are valid only inside their semantic scope.
 * Providers may expose useful optional receipts, but availability alone must
 * never promote them to a completion requirement. Runtime-owned artifact
 * gates are added separately below and are deliberately outside this filter.
 *
 * Add a new entry only when an evidence kind has a narrower semantic scope
 * than its producer interface. This keeps the normalization boundary generic:
 * it removes a mismatched requirement rather than teaching a tool a fake
 * receipt or adding a scenario-specific exception.
 */
function normalizeModelEvidenceGates(
  step: PlanStepProposal,
  task: TaskSpec,
): PlanStepProposal {
  const policy = taskEvidencePolicyForTaskUnderstanding(canonicalTaskUnderstanding(task),
    planningEvidenceSources(task, step.sourceConstraint?.requiredUploadedSourceIds ?? []));
  const capabilityNormalized = normalizeIncompatibleStructuredSourceCapabilities(step, task, policy);
  const contract = capabilityNormalized.evidenceContract;
  if (contract === undefined) return capabilityNormalized;
  const removedKinds = new Set(contract.requiredKinds.filter((kind) => !modelMayRequireEvidenceKind(kind, policy)));
  if (removedKinds.size === 0) return capabilityNormalized;
  return {
    ...capabilityNormalized,
    evidenceContract: {
      ...contract,
      requiredKinds: contract.requiredKinds.filter((kind) => !removedKinds.has(kind)),
    },
    successCriteria: capabilityNormalized.successCriteria.filter((criterion) => !removedKinds.has(criterion.id as EvidenceKind)),
  };
}

/** Capability selection is producer eligibility, never a reason to add a gate. */
function modelMayRequireEvidenceKind(kind: EvidenceKind, policy: TaskEvidencePolicy): boolean {
  if (kind === "schema_summary") return policy.requiredKinds.schemaSummary;
  if (kind === "record_counts") return policy.requiredKinds.recordCounts;
  if (kind === "structured_extraction_artifact") return policy.requiredKinds.structuredExtractionArtifact;
  if (kind === "table_coverage") return policy.requiredKinds.tableCoverage;
  return true;
}

/**
 * A document corpus cannot be silently reclassified as tables by an available
 * extractor.  Preserve normal source acquisition by substituting the matching
 * generic reader when the Runtime made one eligible for this Run.
 */
function normalizeIncompatibleStructuredSourceCapabilities(
  step: PlanStepProposal,
  task: TaskSpec,
  policy: TaskEvidencePolicy,
): PlanStepProposal {
  if (policy.sourceShape !== "document_corpus") return step;
  const structuredCapabilities = new Set([
    "uploaded_table_extraction",
    "visible_table_extraction",
    "workspace_structured_artifact_read",
  ]);
  const requiredCapabilities = step.requiredCapabilities.filter((capability) => !structuredCapabilities.has(capability));
  if (requiredCapabilities.length === step.requiredCapabilities.length) return step;
  const available = new Set(planningCapabilitiesForTask(task).map((capability) => capability.id));
  const needsSourceSummary = step.evidenceContract?.requiredKinds.includes("source_summary") === true;
  if (needsSourceSummary && !requiredCapabilities.some((capability) =>
    capability === "uploaded_source_read" || capability === "visible_directory_read" || capability === "workspace_file_read",
  )) {
    if ((task.visibleDirectories?.length ?? 0) > 0 && available.has("visible_directory_read")) {
      requiredCapabilities.push("visible_directory_read");
    } else if ((task.sources?.length ?? 0) > 0 && available.has("uploaded_source_read")) {
      requiredCapabilities.push("uploaded_source_read");
    }
  }
  return { ...step, requiredCapabilities };
}

function uniquePlannerStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))];
}

function terminalLeafStepIds(steps: readonly PlanStepProposal[]): ReadonlySet<string> {
  const dependedOn = new Set(steps.flatMap((step) => step.dependencies));
  return new Set(steps
    .filter((step) => (step.kind ?? "leaf") === "leaf" && !dependedOn.has(step.id))
    .map((step) => step.id));
}

function normalizeConversationOnlyTerminalStep(
  step: PlanStepProposal,
  terminalStepIds: ReadonlySet<string>,
  taskProfile: TaskProfile,
  task: TaskSpec,
): PlanStepProposal {
  const conversationOnly = (taskProfile.deliverySurface === "conversation" && taskProfile.artifactKind === "none")
    || task.responseOnly === true;
  if (!conversationOnly) return step;
  // A terminal fact-acquisition leaf can legitimately both acquire bounded
  // evidence and answer in the conversation (for example, a directory count).
  // It still has no artifact delivery surface, so it must receive the same
  // conversation normalization as any other terminal reply leaf.
  if (!terminalStepIds.has(step.id) || step.role === "repair") return step;
  const keepConversationKind = (kind: string) => !isArtifactDeliveryEvidenceKind(kind) && kind !== "delivery_receipt";
  const requiredKinds = step.evidenceContract?.requiredKinds.filter(keepConversationKind);
  return {
    ...step,
    evidenceContract: step.evidenceContract && requiredKinds?.length ? { ...step.evidenceContract, requiredKinds } : undefined,
    successCriteria: step.successCriteria.filter(criterion => keepConversationKind(criterion.id)),
  };
}

function isArtifactDeliveryEvidenceKind(kind: string): kind is typeof ARTIFACT_DELIVERY_EVIDENCE_KIND_VALUES[number] {
  return (ARTIFACT_DELIVERY_EVIDENCE_KIND_VALUES as readonly string[]).includes(kind);
}

function coreSuccessCriterionDescription(step: PlanStepProposal, task: TaskSpec): string {
  const ownedTargets = (step.targetIds ?? [])
    .map((targetId) => task.canonicalState.targets[targetId])
    .filter((target): target is NonNullable<typeof target> => target !== undefined);
  // File delivery is derived from the canonical target contract. A source
  // acquisition objective may mention a page or browser while owning no
  // user-visible target, and therefore must not acquire an HTML obligation.
  if (ownedTargets.some((target) => target.surface === "workspace_artifact")) {
    return "Deliver the requested workspace artifact with an observable workspace path and non-empty file evidence.";
  }
  const ownsConversationTarget = ownedTargets.some((target) => target.surface === "conversation");
  // A source-backed conversation delivery has two independent obligations:
  // acquire trustworthy facts and answer the user's question with them.  The
  // former must not silently replace the latter simply because a source
  // provider returns a well-structured record.
  if (ownsConversationTarget && step.role !== "fact_acquisition") {
    return "Directly fulfill the user-facing delivery target by synthesizing the relevant evidence into the requested answer or explanation. Source extracts, field tables, and raw evidence alone are supporting material, not a substitute for the requested result.";
  }
  if (step.role === "fact_acquisition") {
    return "Produce a bounded fact summary with available source references and explicit caveats for unavailable facts.";
  }
  return "Produce observable evidence for the step objective without making unrequested optional enhancements blocking.";
}

function isEmptyConversationWorkspace(task: TaskSpec): boolean {
  return task.workspaceFacts?.schema === "planning.workspaceFacts/v1"
    && task.workspaceFacts.kind === "conversation_workspace"
    && task.workspaceFacts.state === "empty"
    && task.workspaceFacts.visibleDirectoryCount === 0
    && (task.workspaceFacts.sourceCount ?? 0) === 0;
}

function explicitWorkspaceInspectionRequested(input: string): boolean {
  const text = normalizePlannerText(input);
  return /(?:inspect|scan|explore|check|read|analyze|modify|update|refactor|debug|fix|look\s+at|查看|检查|分析|梳理|定位|修改|修复|调试|基于现有)/iu.test(text)
    && /(?:workspace|project|repo|repository|codebase|source|directory|folder|files?|工作区|项目|仓库|代码库|源码|目录|文件|已有|现有)/iu.test(text);
}

function isWorkspaceInspectionStep(step: PlanStepProposal): boolean {
  const text = normalizePlannerText([
    step.id,
    step.objective,
    ...step.successCriteria.map((criterion) => criterion.description),
  ].join("\n"));
  if (isArtifactDeliveryReceiptStep(step, text)) return false;
  const usesInspectionTools = step.requiredCapabilities.includes("workspace_file_read")
    || step.requiredCapabilities.includes("visible_directory_read");
  return usesInspectionTools
    && /(?:workspace|project|repo|repository|codebase|entry|framework|directory|folder|工作区|项目|仓库|代码库|入口|技术栈|目录|文件结构)/iu.test(text)
    && /(?:inspect|scan|explore|identify|determine|survey|inventory|勘察|检查|识别|确定|梳理|探查)/iu.test(text);
}

function isArtifactDeliveryReceiptStep(step: PlanStepProposal, text: string): boolean {
  if (!isArtifactProducingStep(step)) return false;
  const hasDeliveryIntent = /(?:deliver|delivery|create|produce|generate|write|build|export|save|artifact|file|path|workspace path|交付|创建|生成|制作|写入|构建|导出|保存|产物|文件|路径|工作区路径)/iu
    .test(text);
  if (!hasDeliveryIntent) return false;
  return /(?:receipt|readback|non-empty|openable|readable|exists|local build|local read|交付回执|读取确认|读回|非空|可打开|可读|本地构建|本地读取|路径明确)/iu
    .test(text);
}

function isArtifactProducingStep(step: PlanStepProposal): boolean {
  return step.requiredCapabilities.includes("workspace_artifact_write")
    || step.evidenceContract?.requiredKinds.some((kind) => isArtifactDeliveryEvidenceKind(kind)) === true;
}

function isUnrequestedOptionalEnhancementCriterion(description: string, userInput: string): boolean {
  const criterion = normalizePlannerText(description);
  const input = normalizePlannerText(userInput);
  if (explicitStrictQualityRequested(input)) return false;
  if (explicitSourceStrictnessRequested(input) && matchesSourceStrictness(criterion)) return false;
  if (explicitVisualEnhancementRequested(input) && matchesVisualEnhancement(criterion)) return false;
  if (explicitNavigationEnhancementRequested(input) && matchesNavigationEnhancement(criterion)) return false;
  if (explicitExampleEnhancementRequested(input) && matchesExampleEnhancement(criterion)) return false;
  return matchesSourceStrictness(criterion)
    || matchesVisualEnhancement(criterion)
    || matchesNavigationEnhancement(criterion)
    || matchesExampleEnhancement(criterion);
}

function explicitStrictQualityRequested(input: string): boolean {
  return /(?:strict quality|must pass acceptance|pixel-perfect|release validation|严格质量|必须验收|终检|发布验收|上线验收)/iu.test(input)
    || /(?:verify|check|test|validate).{0,60}before\s+(?:deliver|delivery|handing|sending)|(?:检查|验证|测试|验收).{0,30}(?:通过|完成).{0,12}再(?:交付|给我|发送)|(?:交付|发送)前.{0,20}(?:必须|务必).{0,20}(?:检查|验证|测试|验收)/iu.test(input);
}

function explicitSourceStrictnessRequested(input: string): boolean {
  return /(?:official|authoritative|full-text|source verification|cite every|标准全文|官方|权威|来源核验|逐条|逐项|精确条款|引用每|出处完整)/iu.test(input);
}

function explicitVisualEnhancementRequested(input: string): boolean {
  return /(?:visual|theme|beautiful|polish|design|chart|diagram|matrix|timeline|professional|视觉|主题|美观|设计|图表|流程图|矩阵|时间线|专业|排版)/iu.test(input);
}

function explicitNavigationEnhancementRequested(input: string): boolean {
  return /(?:html[-_ ]?ppt|presentation|slides?|deck|keyboard|progress|pagination|responsive|navigation|screen|演示|课件|幻灯片|键盘|进度|页码|响应式|导航|翻页|演示屏)/iu.test(input);
}

function explicitExampleEnhancementRequested(input: string): boolean {
  return /(?:case|exercise|example|practice|misconception|案例|练习|示例|实操|误区)/iu.test(input);
}

function matchesSourceStrictness(text: string): boolean {
  return /(?:official|authoritative|full-text|standard version|must cite|权威|官方|标准全文|标准版本|逐条|逐项|精确条款|完整来源)/iu.test(text)
    || /(?:无法确认|无法获得|不可访问).{0,24}(不(?:能|得)|阻塞|失败|未完成)/iu.test(text);
}

function matchesVisualEnhancement(text: string): boolean {
  return /(?:visual theme|professional|polish|clear typography|chart|diagram|matrix|timeline|flow|no overflow|unreadable|视觉主题|专业统一|排版清晰|图表|流程|矩阵|时间路线|可视化|无明显内容溢出|不可读元素|美观|高级)/iu.test(text);
}

function matchesNavigationEnhancement(text: string): boolean {
  return /(?:keyboard|progress|page number|pagination|responsive|common screen|navigation|键盘翻页|页码|进度提示|适配|常见演示屏幕|逐页导航|浏览运行检查)/iu.test(text);
}

function matchesExampleEnhancement(text: string): boolean {
  return /(?:case|exercise|example|practice|misconception|roadmap|案例|练习|示例|实操|常见误区|路线图)/iu.test(text);
}

function normalizePlannerText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function parseOutcomePlanProposal(draft: unknown, task: TaskSpec): PlanProposal {
  try {
    const value = requireRecord(draft, "submit_outcome_plan arguments");
    if (value.schema !== "agentloop.planDraft/v2") {
      throw new AppError("PLANNING_ERROR", "This request requires agentloop.planDraft/v2 with an explicit execution selection for every leaf", 422, {
        planDiagnostics: [planDiagnostic("schema", value.schema, "agentloop.planDraft/v2")],
      });
    }
    if (Array.isArray(value.leaves)) {
      const skillIds = new Set(task.availableSkills.map(skill => skill.id));
      const capabilityIds = new Set(planningCapabilitiesForTask(task).map(capability => capability.id));
      const diagnostics = value.leaves.flatMap((leaf: any, index: number) => {
        if (leaf?.execution?.kind !== "skills" || !Array.isArray(leaf.execution.bindings)) return [];
        const mistakenCapabilities = leaf.execution.bindings
          .map((binding: any) => binding?.skillId)
          .filter((id: unknown): id is string => typeof id === "string" && !skillIds.has(id) && capabilityIds.has(id));
        return mistakenCapabilities.length === 0 ? [] : [planDiagnostic(`leaves[${index}].execution`, leaf.execution,
          `execution.kind=capabilities and capabilityIds from planning_context.availableCapabilities for ${JSON.stringify(mistakenCapabilities)}; these identifiers are capabilities, not Skill IDs`)];
      });
      if (diagnostics.length) throw new AppError("PLANNING_ERROR", diagnostics.map(item => item.expected).join("; "), 422,
        { planDiagnostics: diagnostics, planningContract: "skill_capability_namespace_mismatch" });
    }
    if (Array.isArray(value.leaves)) {
      const diagnostics = value.leaves.flatMap((leaf: any, index: number) => leaf?.execution?.kind === "conversation"
        && Array.isArray(leaf.targetIds) && leaf.targetIds.some((id: string) => task.canonicalState.targets[id]?.surface === "workspace_artifact")
        ? [planDiagnostic(`leaves[${index}].execution`, leaf.execution, "an explicit Skill or capability method that produces the owned workspace artifact")] : []);
      if (diagnostics.length) throw new AppError("PLANNING_ERROR", "Conversation-only execution cannot produce a workspace artifact", 422, { planDiagnostics: diagnostics });
    }
    const compiled = expandPlanDraft(value, canonicalTaskGoal(task.canonicalState.intent), {
      directDeliveryMethods: directDeliveryMethods(task),
      availableReceiptKinds: [...new Set(planningCapabilitiesForTask(task).flatMap(capability => capability.produces))],
    });
    const { goal, shape, roundScope } = compiled;
    const submittedRoundScope = parseRoundScope(roundScope);
    const localResultTargetIds = submittedRoundScope?.kind === "exploration" ? submittedRoundScope.supportsTargetIds : [];
    const roles = compiled.leaves.flatMap(leaf => leaf.skillBindings);
    const selectedSkillRoles = [...new Map(roles.map(selection => [JSON.stringify([selection.skillId, selection.role]), selection])).values()];
    const leaves = compiled.leaves.map(({ skillBindings, ...leaf }) => ({
      ...leaf, skillIds: [...new Set(skillBindings.map(binding => binding.skillId))],
    }));
    return withHostExecutionContexts({
      schema: "agentloop.outcomePlan/v2",
      goal: requireString(goal, "goal", { max: 20_000 }),
      shape,
      selectedSkillRoles,
      ...roundScopeProposal(roundScope),
      selectedSkillIds: [...new Set(selectedSkillRoles.map((selection) => selection.skillId))],
      steps: leaves.map((item, index) => parseOutcomeLeaf(item, index, task, localResultTargetIds, submittedRoundScope?.kind === "exploration" ? submittedRoundScope.completionBoundary : undefined)),
    }, task);
  } catch (error) {
    if (error instanceof AppError && error.code === "BAD_REQUEST") {
      throw new AppError("PLANNING_ERROR", error.message, 422, {
        ...error.details,
        validationBoundary: "outcome_plan_arguments",
      });
    }
    throw error;
  }
}

function parseOutcomeLeaf(value: unknown, index: number, task: TaskSpec, localResultTargetIds: readonly string[] = [], localCompletion?: string): PlanStepProposal {
  const record = withoutLegacyRequiredFacts(requireRecord(value, `leaves[${index}]`));
  const evidenceContract = record.evidenceContract === undefined || record.evidenceContract === null
    ? undefined
    : parseEvidenceContract(record.evidenceContract, index);
  // Some tool-call providers materialize an omitted optional object as `{}` or
  // as an object whose optional ID arrays are all null. A bare
  // sourceConstraint carries no binding semantics, so canonicalize it to
  // absence before Admission rather than rejecting an otherwise valid Plan.
  const sourceConstraint = record.sourceConstraint === undefined || record.sourceConstraint === null
    ? undefined
    : parseSourceConstraint(record.sourceConstraint, index, task);
  const targetIds = parseTargetIds(record.targetIds, index);
  const resultRequirements: SuccessCriterion[] = record.resultRequirements === undefined ? []
    : parseResultRequirements(record.resultRequirements, targetIds.length ? targetIds : localResultTargetIds, task, index);
  return {
    id: requireString(record.id, `leaves[${index}].id`, { max: 128, pattern: /^[A-Za-z0-9][A-Za-z0-9._-]*$/ }),
    kind: "leaf",
    objective: requireString(record.objective, `leaves[${index}].objective`, { max: 20_000 }),
    dependencies: requireStringArray(record.dependsOn, `leaves[${index}].dependsOn`, 100),
    ...(record.fileInputIds !== undefined && { fileInputIds: requireStringArray(record.fileInputIds, "fileInputIds", 100) }),
    ...(record.inputResultRefs === undefined ? {} : { inputResultRefs: parseDraftResultRefs(record.inputResultRefs) }),
    role: parseOutcomeLeafRole(record.role, index),
    skillIds: requireStringArray(record.skillIds, `leaves[${index}].skillIds`, 100),
    requiredCapabilities: canonicalStringSet(record.requiredCapabilities, `leaves[${index}].requiredCapabilities`, 100),
    ...(sourceConstraint === undefined ? {} : { sourceConstraint }),
    ...(targetIds.length === 0 ? {} : { targetIds }),
    ...(evidenceContract === undefined ? {
      successCriteria: [...resultRequirements, {
        id: localCompletion ? "local_completion" : "delivered",
        description: localCompletion ?? "The requested outcome is delivered to the user.",
        source: "planner" as const,
      }],
    } : {
      evidenceContract,
      successCriteria: [...resultRequirements, ...evidenceContract.requiredKinds.map((kind) => ({
        id: kind,
        description: evidenceCriterionDescription(kind, evidenceContract.caveatPolicy),
        source: "planner" as const,
      }))],
    }),
  };
}

function parseResultRequirements(value: unknown, ownedTargetIds: readonly string[], task: TaskSpec, index: number): SuccessCriterion[] {
  if (!Array.isArray(value) || value.length > 32) throw badRequest(`leaves[${index}].resultRequirements must contain at most 32 properties`);
  return value.flatMap((entry, position) => {
    const row = requireRecord(entry, `resultRequirements[${position}]`);
    const id = requireString(row.id, "requirement id", { max: 100, pattern: /^[A-Za-z0-9][A-Za-z0-9._-]*$/ });
    const targets = requireStringArray(row.targetIds, "requirement targets", 8);
    const checks = requireStringArray(row.checks, "requirement checks", 32);
    if (targets.length === 0 || targets.some(target => !ownedTargetIds.includes(target))) throw badRequest(
      `leaves[${index}].resultRequirements[${position}].targetIds ${JSON.stringify(targets)} must reference this leaf's owning targetIds ${JSON.stringify(ownedTargetIds)}. Copy exact owned IDs. Prerequisite leaves with targetIds: [] must use resultRequirements: [] and pass their output through dependency Results.`);
    const basis = parseModelCriterionBasis(row.basis, "result requirement basis", task.canonicalState);
    if (typeof row.blocking !== "boolean") throw badRequest("Result requirement blocking must be boolean");
    return [...new Set(targets)].map(targetId => ({ id: `result_requirement:${targetId}:${id}`, targetId,
      description: requireString(row.description, "requirement description", { max: 2_000 }), source: "planner" as const,
      basis: { ...basis, targetIds: [targetId] }, blocking: row.blocking as boolean,
      verification: "model_judged" as const,
      ...(checks.length > 0 && basis.kind === "user_requirement" && explicitStrictQualityRequested(canonicalUserInput(task))
        ? { checksRequired: true } : {}),
      ...(checks.length ? { checks } : {}),
    }));
  });
}

function parseTargetIds(value: unknown, index: number): readonly string[] {
  if (value === undefined || value === null) return [];
  return canonicalStringSet(value, `leaves[${index}].targetIds`, 8);
}

function parseSourceConstraint(value: unknown, index: number, task: TaskSpec): PlanStepProposal["sourceConstraint"] {
  const record = requireRecord(value, `leaves[${index}].sourceConstraint`);
  if (Object.keys(record).length === 0) return undefined;
  if (record.bindings === undefined) {
    throw badRequest(`leaves[${index}].sourceConstraint.bindings is required`);
  }
  const bindings = parseSourceConstraintBindings(record.bindings, index, task);
  const requiredUploadedSourceIds = bindings.uploadedSourceIds;
  const requiredVisibleDirectoryIds = bindings.visibleDirectoryIds;
  if (requiredUploadedSourceIds.length === 0 && requiredVisibleDirectoryIds.length === 0) return undefined;
  return {
    ...(requiredUploadedSourceIds.length === 0 ? {} : { requiredUploadedSourceIds }),
    ...(requiredVisibleDirectoryIds.length === 0 ? {} : { requiredVisibleDirectoryIds }),
  };
}

function parseSourceConstraintBindings(value: unknown, index: number, task: TaskSpec): {
  readonly uploadedSourceIds: readonly string[];
  readonly visibleDirectoryIds: readonly string[];
} {
  if (!Array.isArray(value) || value.length > 3) {
    throw badRequest(`leaves[${index}].sourceConstraint.bindings must be an array with at most 3 entries`);
  }
  // A namespace is represented once in the canonical SourceConstraint, but
  // model-produced plans may naturally split several resources of the same
  // kind across multiple bindings. Union those IDs here instead of turning a
  // semantically unambiguous request into a planning failure.
  const byKind = new Map<string, string[]>();
  for (const [bindingIndex, item] of value.entries()) {
    const binding = requireRecord(item, `leaves[${index}].sourceConstraint.bindings[${bindingIndex}]`);
    const kind = requireString(binding.kind, `leaves[${index}].sourceConstraint.bindings[${bindingIndex}].kind`, { max: 64 });
    if (kind !== "uploaded_source" && kind !== "visible_directory") {
      throw badRequest(`leaves[${index}].sourceConstraint.bindings[${bindingIndex}].kind is invalid`);
    }
    const ids = semanticSourceIds(binding.ids, `leaves[${index}].sourceConstraint.bindings[${bindingIndex}].ids`, 20);
    byKind.set(kind, [...new Set([...(byKind.get(kind) ?? []), ...ids])]);
  }
  const uploadedSourceIds = byKind.get("uploaded_source") ?? [];
  const visibleDirectoryIds = byKind.get("visible_directory") ?? [];
  const allowedUploadedSourceIds = new Set((task.sources ?? []).map((source) => source.id));
  const allowedVisibleDirectoryIds = new Set((task.visibleDirectories ?? []).map((directory) => directory.id));
  const invalidUploadedSourceIds = uploadedSourceIds.filter((id) => !allowedUploadedSourceIds.has(id));
  const invalidVisibleDirectoryIds = visibleDirectoryIds.filter((id) => !allowedVisibleDirectoryIds.has(id));
  if (invalidUploadedSourceIds.length > 0 || invalidVisibleDirectoryIds.length > 0) {
    throw badRequest([
      `leaves[${index}].sourceConstraint namespaces do not match canonical Runtime inputs`,
      ...(invalidUploadedSourceIds.length === 0 ? [] : [`invalid uploaded_source IDs: ${invalidUploadedSourceIds.join(", ")}`]),
      ...(invalidVisibleDirectoryIds.length === 0 ? [] : [`invalid visible_directory IDs: ${invalidVisibleDirectoryIds.join(", ")}`]),
    ].join("; "));
  }
  return {
    uploadedSourceIds,
    visibleDirectoryIds,
  };
}

function semanticSourceIds(value: unknown, label: string, maximum: number): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > maximum) {
    throw badRequest(`${label} must be an array with at most ${maximum} entries`);
  }
  const ids = value.map((item, itemIndex) => {
    if (typeof item !== "string") throw badRequest(`${label}[${itemIndex}] must be a string`);
    return item.trim();
  }).filter((item) => item.length > 0);
  return [...new Set(ids)];
}

function parseOutcomeLeafRole(value: unknown, index: number): OutcomeLeafRole {
  const role = requireString(value, `leaves[${index}].role`, { max: 64 });
  if (role === "fact_acquisition" || role === "produce" || role === "deliver" || role === "repair") return role;
  throw badRequest(`leaves[${index}].role is invalid`);
}

function parseEvidenceContract(value: unknown, index: number): EvidenceContract {
  const record = requireRecord(value, `leaves[${index}].evidenceContract`);
  const requiredKinds = canonicalStringSet(record.requiredKinds, `leaves[${index}].evidenceContract.requiredKinds`, 20)
    .filter((kind) => !(SKILL_QA_ONLY_EVIDENCE_KIND_VALUES as readonly string[]).includes(kind))
    .map((kind) => parseEvidenceKind(kind, index));
  if (requiredKinds.length === 0) {
    throw badRequest(`leaves[${index}].evidenceContract.requiredKinds must contain at least 1 Runtime evidence kind`);
  }
  const caveatPolicy = parseCaveatPolicy(record.caveatPolicy, index);
  return { requiredKinds, caveatPolicy };
}

function parseEvidenceKind(value: string, index: number): EvidenceKind {
  if ((EVIDENCE_KIND_VALUES as readonly string[]).includes(value)) return value as EvidenceKind;
  throw badRequest(`leaves[${index}].evidenceContract.requiredKinds contains unsupported evidence kind ${value}`);
}

function parseCaveatPolicy(value: unknown, index: number): CaveatPolicy {
  const policy = requireString(value, `leaves[${index}].evidenceContract.caveatPolicy`, { max: 64 });
  if ((CAVEAT_POLICY_VALUES as readonly string[]).includes(policy)) return policy as CaveatPolicy;
  throw badRequest(`leaves[${index}].evidenceContract.caveatPolicy is invalid`);
}

function evidenceCriterionDescription(kind: EvidenceKind, caveatPolicy: CaveatPolicy): string {
  const suffix = caveatPolicy === "none" ? "" : ` Caveat policy: ${caveatPolicy}.`;
  switch (kind) {
    case "source_summary":
      return `A bounded source summary is available.${suffix}`;
    case "source_urls":
      return `Source URLs or equivalent source references are available.${suffix}`;
    case "schema_summary":
      return `A bounded schema or field summary is available.${suffix}`;
    case "record_counts":
      return `Record, row, range, or cell counts are available.${suffix}`;
    case "table_coverage":
      return `All extracted tables are covered by the summary.${suffix}`;
    case "structured_extraction_artifact":
      return `A durable structured extraction artifact or content-addressed reference is available.${suffix}`;
    case "artifact_path":
      return "The delivered artifact path is recorded.";
    case "artifact_non_empty":
      return "The delivered artifact is non-empty.";
    case "artifact_acceptance":
      return "A structured artifact acceptance evidence object records the applicable file, format, openability, tool-reported checks, and caveats.";
    case "artifact_openable":
      return "The delivered artifact can be opened by the appropriate local/browser tool.";
    case "format_matches_request":
      return "The delivered artifact format matches the user request.";
    case "basic_navigation":
      return "Basic navigation is a Skill-owned QA signal, not generic Runtime delivery evidence.";
    case "delivery_receipt":
      return "A delivery receipt identifies the final user-facing result.";
    case "explicit_caveats":
      return `Unavailable or unverified facts are explicitly caveated.${suffix}`;
  }
}

function canonicalStringSet(value: unknown, label: string, maximum: number): string[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw badRequest(`${label} must be an array with at most ${maximum} entries`);
  }
  return [...new Set(value.map((item, index) =>
    requireString(item, `${label}[${index}]`, { max: 128 })
  ))];
}

/** Keep the normalized candidate available for diagnostics only if shape
 * validation fails. Consumers must never admit a rejected candidate. */
export function compilePlanCandidate(draft: unknown, task: TaskSpec):
  | { ok: true; proposal: PlanProposal }
  | { ok: false; stage: "proposal" | "shape"; error: AppError; diagnosticCandidate?: PlanProposal } {
  let proposal: PlanProposal | undefined;
  try {
    if (!draft || typeof draft !== "object" || Array.isArray(draft)) {
      throw new AppError("PLANNING_ERROR", "submit_outcome_plan arguments must be a JSON object", 422, {
        validationBoundary: "outcome_plan_arguments",
      });
    }
    const parsed = parseOutcomePlanProposal(task.planningPurpose === "replan" ? { ...draft, shape: "recovery_patch" } : draft, task);
    proposal = normalizeOutcomePlanProposal(bindRequiredSkillCompanions(parsed, task.availableSkills), task);
    assertInitialOutcomePlanShape(proposal, task);
    return { ok: true, proposal };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { ok: false, stage: proposal ? "shape" : "proposal", error, diagnosticCandidate: proposal };
  }
}

/** Host and Recovery callers use the same compiler as a model response. */
export function compilePlanDraft(draft: PlanDraftV2Input, task: TaskSpec): PlanProposal {
  const result = compilePlanCandidate(draft, task);
  if (result.ok) return result.proposal;
  const { error } = result;
  if (!["PLANNING_ERROR", "PLAN_NOT_ADMITTED", "BAD_REQUEST"].includes(error.code)) throw error;
  const diagnosticError = error.details?.planningTopology === undefined ? error : new AppError(error.code, error.message, error.status, {
    ...error.details, planDiagnostics: [planDiagnostic("leaves", draft.leaves, JSON.stringify(error.details.planningTopology)),
      ...(draft.shape === undefined ? [] : [planDiagnostic("shape", draft.shape, "the required topology shape")])],
  });
  throw new InitialPlanCompilationError(diagnosticError, draft, task);
}

function parseDraftResultRefs(value: unknown) {
  if (!Array.isArray(value) || value.length > 100) throw badRequest("Draft inputResultRefs must be an array of at most 100 refs");
  const refs = value.map(item => {
    const ref = parseRuntimeResultRef(item);
    if (!ref) throw badRequest("Invalid draft inputResultRef");
    return ref;
  });
  if (new Set(refs.map(ref => ref.resultId)).size !== refs.length) throw badRequest("Draft inputResultRefs must be unique");
  return refs;
}

export function withHostExecutionContexts(proposal: PlanProposal, task: TaskSpec): PlanProposal {
  const contexts = parseHostExecutionContexts(task.executionContexts ?? []);
  if (!contexts.length) return proposal;
  const known = new Set(Object.keys(task.canonicalState.targets));
  if (contexts.some(context => context.targetIds.some(id => !known.has(id)))) throw badRequest("Host execution context names an unknown canonical target");
  return { ...proposal, steps: proposal.steps.map(step => {
    const supports = new Set([...(step.targetIds ?? []), ...proposal.steps.filter(consumer => dependsOnStep(consumer.id, step.id, proposal.steps)).flatMap(consumer => consumer.targetIds ?? []),
      ...roundSupportTargetIds(proposal.roundScope)]);
    const selected = contexts.filter(context => context.targetIds.some(id => supports.has(id)));
    return selected.length ? { ...step, executionContexts: selected } : step;
  }) };
}
