import { bindSingleConsumerInputs, directoryBinding, selectedFiles, selectedUploadIds } from "./selected-inputs.ts";
import { resolveCapabilityRequirements } from "./capability-requirements.ts";
import { activationPrerequisiteMet, resolveToolNamesForCapabilities, uploadReader } from "./step-execution-binding.ts";
import { dependsOnStep, withoutLegacyRequiredFacts } from "./plan-utils.ts";
import { builtinArtifactVerificationCapabilities, checksForEvidenceKind } from "../acceptance/verification-capabilities.ts";
import { temporalReassessmentStepIds } from "../runtime/canonical-run-state.ts";
import { randomUUID } from "node:crypto";
import { parseHostExecutionContexts } from "./execution-context.ts";
import { AppError } from "../shared/errors.ts";
import { planDiagnostic } from "./plan-diagnostics.ts";
import { buildSkillReferenceMap } from "../skills/skill-identity.ts";
import { canBindSkillDeliveryOutputs } from "../skills/skill-execution-manifest.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";
import { taskEvidencePolicyForTaskUnderstanding, type StructuredTaskUnderstanding } from "../runtime/task-intent.ts";
import {
  assertCanonicalDeliveryTargetInventory,
  canonicalRunStateRef,
  canonicalTaskGoal,
  canonicalDeliveryPlanScope,
  type CanonicalDeliveryTarget,
  type CanonicalRunState,
} from "../runtime/canonical-run-state.ts";
import type { ArtifactTarget, TaskSpec, EvidenceContract, EvidenceKind, ExecutionPlan, PlanProposal, PlanStep, PlanningCapability, PlanningToolSummary, RefinementState, StepExecutionBinding, SuccessCriterion } from "./contracts.ts";
import { selectedTurnResults, mergeRuntimeResultBindings, parseRuntimeResultBinding, parseRuntimeResultRef, type RuntimeResultBinding, type RuntimeResultRef } from "../runtime/runtime-result.ts";
import { admitCriterionBasis, assertCriterionBasis } from "./criterion-basis.ts";
import { roundSupportTargetIds, validateRoundScope } from "./round-scope.ts";
import { planningAdmission, type PlanAdmissionPolicy } from "./progressive-plan.ts";
import { compileGoalEvaluationContract, assertGoalEvaluationContract, inheritTargetRequirements } from "./evaluation-contract.ts";
import { WORKSPACE_ARTIFACT_DELIVERY_FACTS, withWorkspaceArtifactDeliveryFacts } from "./artifact-delivery-contract.ts";
import {
  createStepExecutionBinding,
  createGoalStepExecutionBinding,
  unknownUploadedSourceIds,
  unknownVisibleDirectoryIds,
  unknownToolSourceIds,
  unknownPlanningCapabilities,
  unresolvedToolSourceIds,
  unsatisfiedToolCapabilities,
  skillToolRequirements,
  planningCapabilitiesFromTools,
  planningCapabilitiesFromSkills,
  skillOperationCapabilityId,
  skillIdFromOperationCapabilityId,
} from "./step-execution-binding.ts";


const SKILL_QA_ONLY_EVIDENCE_KINDS = new Set(["basic_navigation"]);
const ARTIFACT_DELIVERY_EVIDENCE_KINDS = new Set([
  "artifact_path",
  "artifact_non_empty",
  "artifact_acceptance",
  "artifact_openable",
  "format_matches_request",
]);
const TOOL_PRODUCED_EVIDENCE_KINDS = new Set([
  "schema_summary",
  "record_counts",
  "table_coverage",
  "structured_extraction_artifact",
  "artifact_path",
  "artifact_non_empty",
  "artifact_acceptance",
  "artifact_openable",
  "format_matches_request",
]);
const REUSABLE_SOURCE_EVIDENCE_KINDS = new Set<EvidenceKind>([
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
const SOURCE_PROVIDER_EVIDENCE_KINDS = new Set<EvidenceKind>([
  "source_summary",
  "source_urls",
  "schema_summary",
  "record_counts",
  "table_coverage",
  "structured_extraction_artifact",
  "explicit_caveats",
]);

export function admitPlan(input: {
  runId: string;
  proposal: PlanProposal;
  /** Persisted recovery authority; retained Steps bypass definition regeneration. */
  currentPlan?: ExecutionPlan;
  /** Runtime-derived invalidation from an accepted user amendment; never a model field. */
  supersededStepIds?: ReadonlySet<string>;
  availableSkills: readonly PrivateSkill[];
  availableToolNames: ReadonlySet<string>;
  availableTools?: readonly PlanningToolSummary[];
  availableCapabilities?: readonly PlanningCapability[];
  availableUploadedSourceIds?: readonly string[];
  availableVisibleDirectoryIds?: readonly string[];
  /** A receipt is usable only through an admitted consumption edge. */
  reusableResultEvidence?: TaskSpec["reusableResultEvidence"];
  /** Server-validated Runtime Result inputs for this new Plan. */
  resultBindings?: readonly RuntimeResultBinding[];
  priorRoundResult?: import("./contracts.ts").RoundResultCard;
  /** Persisted Results verified by the caller, from which new leaves may select inputs. */
  availableResultRefs?: readonly RuntimeResultRef[];
  /** Delivery targets owned by this Round. Omit for the initial whole-goal Plan. */
  targetScopeIds?: readonly string[];
  /** Runtime-selected policy; direct callers default to historical strict admission. */
  admissionPolicy?: PlanAdmissionPolicy;
  /** Trusted Runtime choice for a deterministically compiled current work scope; never a model field. */
  localMethodSelection?: "at_dispatch";
  /** The Run-owned state is the only task-semantics authority at Admission. */
  canonicalState: CanonicalRunState;
  now?: number;
}): ExecutionPlan {
  if (input.canonicalState.runId !== input.runId) reject("Canonical Run State belongs to another Run");
  if (input.currentPlan !== undefined && input.currentPlan.runId !== input.runId) reject("Current Plan belongs to another Run");
  assertCanonicalDeliveryTargetInventory(input.canonicalState);
  const taskSemantics = input.canonicalState.intent.understanding;
  const allCanonicalTargets = Object.values(input.canonicalState.targets);
  const policy = input.admissionPolicy ?? "strict-v1";
  const localMethods = input.localMethodSelection === "at_dispatch";
  if (localMethods && input.canonicalState.executionProtocol?.orchestration !== "goal-execution-v1") {
    reject("Dispatch-time method selection requires goal-execution-v1 Run authority");
  }
  const roundScope = validateRoundScope(input.proposal, input.canonicalState, input.targetScopeIds, policy);
  const ownedTargetIds = roundScope === undefined ? input.targetScopeIds
    : roundScope.kind === "prerequisite" || roundScope.kind === "exploration" ? [] : roundScope.targetIds;
  const selectedTargetIds = roundScope?.kind === "exploration" ? roundScope.supportsTargetIds : ownedTargetIds;
  const targetScope = selectedTargetIds === undefined
    ? allCanonicalTargets
    : allCanonicalTargets.filter((target) => selectedTargetIds.includes(target.targetId));
  if (selectedTargetIds !== undefined && targetScope.length !== new Set(selectedTargetIds).size) {
    reject("Plan target scope contains unknown canonical delivery target(s)");
  }
  const canonicalTargets = targetScope;
  if (input.proposal.replan === true && input.currentPlan?.runId !== input.runId) {
    reject("Replan requires the persisted current Plan of this Run");
  }
  const deliveryScope = canonicalDeliveryPlanScope(input.canonicalState, targetScope.map((target) => target.targetId));
  const acceptedTargetIds = new Set(deliveryScope.acceptedTargets.map((target) => target.targetId));
  const taskIntent = taskSemantics.intent;
  const canonicalRequiredToolSourceIds = input.canonicalState.intent.requiredToolSourceIds;
  const retainedIds = input.proposal.retainedStepIds ?? [];
  assertUnique(retainedIds, "retained step IDs");
  const retained = new Map<string, PlanStep>();
  if (retainedIds.length > 0 && (input.proposal.shape !== "recovery_patch" || input.currentPlan?.runId !== input.runId)) {
    reject("Retaining Steps requires the persisted current Plan of this Run and a recovery_patch");
  }
  for (const id of retainedIds) {
    const step = input.currentPlan?.steps.find(step => step.id === id && step.retiredAt === undefined);
    if (step === undefined) reject(`Cannot retain unknown or retired Step ${id}`);
    retained.set(id, step);
  }
  for (const step of input.proposal.steps) {

    if (step.executionContexts !== undefined) {
      const contexts = parseHostExecutionContexts(step.executionContexts);
      if (contexts.some(context => context.targetIds.some(id => input.canonicalState.targets[id] === undefined))) reject("Host execution context names an unknown canonical target");
    }
    if (input.currentPlan?.steps.some(old => old.id === step.id)) {
      reject(`Existing Step ${step.id} must be retained by reference; a replacement requires a new Step id`);
    }
  }
  const reassessmentStepIds = input.currentPlan === undefined ? [] : temporalReassessmentStepIds(input.canonicalState, input.currentPlan);
  for (const step of input.currentPlan?.steps ?? []) {
    if (!reassessmentStepIds.includes(step.id) && !input.supersededStepIds?.has(step.id) && step.status === "completed" && step.retiredAt === undefined && !retained.has(step.id)) {
      reject(`Completed Step ${step.id} must be retained by reference`);
    }
  }
  const retainedProposals = [...retained.values()].map(step => ({
    ...step,
    targetIds: step.executionBinding.targetIds,
  }));
  let proposal = bindActivationPrerequisites(input, [...retainedProposals, ...input.proposal.steps]);
  // Recovery changes the schedule, not the authority of its accepted inputs.
  // These bindings come from persisted/server-validated state, never from the
  // model's replacement Plan (whose schema intentionally cannot grant inputs).
  const resultBindings = mergeRuntimeResultBindings(input.currentPlan?.resultBindings ?? [], input.resultBindings ?? []);
  assertRuntimeResultBindings(resultBindings);
  const availableResultIds = new Set([
    ...(input.availableResultRefs ?? []),
    ...resultBindings.map(binding => binding.result),
    ...(input.currentPlan?.steps ?? []).flatMap(step => step.evidence?.publishedResult === undefined ? [] : [step.evidence.publishedResult.ref]),
    ...(input.currentPlan?.steps ?? []).flatMap(step => step.executionBinding.inputResultRefs ?? []),
  ].map(ref => ref.resultId));
  for (const step of input.proposal.steps) {
    const seen = new Set<string>();
    for (const ref of step.inputResultRefs ?? []) {
      const parsed = parseRuntimeResultRef(ref);
      if (parsed === undefined || !availableResultIds.has(parsed.resultId)) reject(`Step ${step.id} selects an unavailable Runtime Result`);
      if (seen.has(parsed.resultId)) reject(`Step ${step.id} selects a duplicate Runtime Result`);
      seen.add(parsed.resultId);
    }
  }
  if (proposal.steps.length === 0 || proposal.steps.length > 100) {
    reject("Plan must contain between 1 and 100 steps");
  }
  const recoveryPlan = proposal.shape === "recovery_patch" || proposal.replan === true;
  const turn = input.canonicalState.intent.turnResolution;
  const peers = selectedTurnResults(turn);
  const selectedUploads = selectedUploadIds(turn);
  const directories = directoryBinding(turn).visibleDirectoryIds;
  // An application or Recovery can offer the full grant. It cannot enlarge
  // the user's selection by naming another authorized input on a leaf.
  const admissibleUploads = (input.availableUploadedSourceIds ?? []).filter(id => !turn || selectedUploads?.includes(id));
  const admissibleDirectories = (input.availableVisibleDirectoryIds ?? []).filter(id => !turn || directories.includes(id));
  const delivery = !roundScope || roundScope.kind === "delivery";
  if (!input.currentPlan && !recoveryPlan && delivery) proposal = bindSingleConsumerInputs(proposal, turn, input.priorRoundResult);
  const availableSkills = buildSkillReferenceMap(input.availableSkills);
  const selectedSkillIds = proposal.selectedSkillIds.map((skillReference) => {
    const skill = availableSkills.get(skillReference);
    if (skill === undefined) reject(`Plan selected unavailable Skill ${skillReference}`);
    return skill.id;
  });
  assertUnique(selectedSkillIds, "selected skill IDs");
  for (const skillId of selectedSkillIds) {
    if (!availableSkills.has(skillId)) reject(`Plan selected unavailable Skill ${skillId}`);
  }

  const stepIds = proposal.steps.map((step) => step.id);
  assertUnique(stepIds, "step IDs");
  const stepIdSet = new Set(stepIds);
  const dependedOnStepIds = new Set(proposal.steps.flatMap((step) => step.dependencies));
  const selectedSet = new Set(selectedSkillIds);
  const selectedRoleBySkillId = new Map<string, string>();
  for (const selection of proposal.selectedSkillRoles ?? []) {
    const skill = availableSkills.get(selection.skillId);
    selectedRoleBySkillId.set(skill?.id ?? selection.skillId, selection.role);
  }
  const boundSkillIds = new Set<string>();
  const canProduceFiles = hasFileProducer((input.availableTools ?? []).filter(tool => input.availableToolNames.has(tool.name)));
  if (roundScope?.kind === "exploration" && !canProduceFiles && allCanonicalTargets.some(target => target.status !== "accepted" && target.surface === "workspace_artifact")) {
    throw new AppError("PLAN_NOT_ADMITTED", "Exploration cannot defer a known unavailable final file-production capability", 422, {
      blockingIssues: [{ code: "FINAL_CAPABILITY_UNAVAILABLE", capability: "file_production", deferrable: false }],
    });
  }
  const availableCapabilities = input.availableCapabilities
    ?? [...planningCapabilitiesFromTools(input.availableTools ?? []), ...planningCapabilitiesFromSkills(input.availableSkills)];
  const explicitlyRequiredSourceIds = new Set(canonicalRequiredToolSourceIds);
  // Compile selected source methods once. Both exact ToolSource binding and
  // minimum provenance below consume this view, so they cannot disagree about
  // whether the same capability selected a source.
  const selectedCapabilities = new Map(proposal.steps.filter(step => (step.kind ?? "leaf") === "leaf").map(step => {
    const ids = new Set(step.requiredCapabilities);
    return [step.id, availableCapabilities.filter(capability => ids.has(capability.id))] as const;
  }));
  const selectedSourceMethods = new Map([...selectedCapabilities].map(([stepId, capabilities]) => [stepId,
    capabilities.filter(capability => capability.sourceKinds.length > 0
      || capability.id !== "authorized_tool_use" && (capability.sourceIds?.length ?? 0) > 0
        && capability.produces.some(kind => SOURCE_GROUNDING_EVIDENCE_KINDS.has(kind))
      || capability.sourceIds?.some(sourceId => explicitlyRequiredSourceIds.has(sourceId)) === true
    ).map(capability => ({
      capabilityId: capability.id, sourceIds: capability.sourceIds ?? [],
      sourceKinds: capability.sourceKinds, produces: capability.produces,
    })),
  ] as const));
  // A selected generation operation can attest to its bound inputs without
  // becoming an independently callable source reader.
  const selectedSourceEvidence = new Set([...selectedCapabilities].flatMap(([stepId, capabilities]) =>
    capabilities.some(cap => cap.produces.includes("source_summary") && (cap.category === "skill_operation"
      || selectedSourceMethods.get(stepId)?.some(method => method.capabilityId === cap.id))) ? [stepId] : []));
  const hasDependencySource = (step: PlanProposal["steps"][number], seen = new Set<string>()): boolean => step.dependencies.some(id => {
    if (seen.has(id)) return false;
    seen.add(id);
    const parent = proposal.steps.find(candidate => candidate.id === id);
    return parent !== undefined && (selectedSourceEvidence.has(id) || (parent.sourceConstraint?.requiredUploadedSourceIds?.length ?? 0) > 0
      || parent.evidenceContract?.requiredKinds.some(value => SOURCE_GROUNDING_EVIDENCE_KINDS.has(value)) === true
      || hasDependencySource(parent, seen));
  });
  const scopedReusableKinds = new Map<string, readonly EvidenceKind[]>();
  const consumedToolSources = new Set<string>();
  for (const step of proposal.steps) {
    if (step.kind === "milestone") continue;
    const selected = input.reusableResultEvidence?.filter(item => step.inputResultRefs?.some(ref => ref.resultId === item.result.resultId)) ?? [];
    const requiredSources = [...canonicalRequiredToolSourceIds, ...(step.sourceConstraint?.requiredToolSourceIds ?? [])];
    const methods = (selectedSourceMethods.get(step.id) ?? []).filter(method => method.capabilityId !== "authorized_tool_use");
    const reusable = [...new Set(selected.flatMap(item => item.evidenceKinds))].filter(kind => {
      const sources = new Set(selected.filter(item => item.evidenceKinds.includes(kind)).flatMap(item => item.toolSourceIds));
      return requiredSources.every(id => sources.has(id))
        && methods.every(method => !method.sourceIds.length || method.sourceIds.some(id => sources.has(id)));
    });
    if (reusable.includes("source_summary")) {
      scopedReusableKinds.set(step.id, reusable);
      for (const item of selected) if (item.evidenceKinds.includes("source_summary"))
        for (const id of item.toolSourceIds) consumedToolSources.add(id);
    }
  }
  const reusesSourceEvidence = (step: PlanProposal["steps"][number]) => scopedReusableKinds.has(step.id);

  const fileIds = selectedFiles(input.canonicalState.intent.turnResolution).map(item => item.id);
  const newLeaves = input.proposal.steps.filter(step => (step.kind ?? "leaf") === "leaf");
  const consumed = new Set([...retained.values()].flatMap(step => step.executionBinding.fileInputIds ?? []));
  const remaining = fileIds.filter(id => !consumed.has(id));
  const implicitConsumer = remaining.length && !recoveryPlan && !input.currentPlan && newLeaves.length === 1 && !newLeaves[0].fileInputIds ? newLeaves[0].id : undefined;
  const missingFiles = remaining.filter(id => !newLeaves.some(step => step.fileInputIds?.includes(id)));
  if (!implicitConsumer && (!roundScope || roundScope.kind === "delivery") && missingFiles.length) {
    reject("Choose the leaves that consume the selected originals", {
      planDiagnostics: newLeaves.map((_, index) => planDiagnostic("leaves[" + index + "].inputs", undefined,
        "Assign each selected_file to a consuming leaf: " + missingFiles.join(", "))),
    });
  }
  const steps: PlanStep[] = proposal.steps.map((step, position) => {
    const persisted = retained.get(step.id);
    if (persisted !== undefined) {
      for (const id of persisted.dependencies) {
        if (!stepIdSet.has(id)) reject(`Retained Step ${step.id} has omitted dependency ${id}; replace the dependent with a new Step id`);
      }
      if (persisted.parentId !== undefined && !stepIdSet.has(persisted.parentId)) reject(`Retained Step ${step.id} has omitted parent ${persisted.parentId}`);
      for (const id of persisted.skillIds) {
        if (!selectedSet.has(id)) reject(`Retained Step ${step.id} binds unselected Skill ${id}`);
        boundSkillIds.add(id);
      }
      // The reference carries no editable fields. Keep the original execution,
      // evidence and acceptance contract, including its canonical provenance.
      return persisted;
    }
    const kind = step.kind ?? "leaf";
    const refinementState = normalizeRefinementState(kind, step.refinementState);
    assertUnique(step.dependencies, `dependencies for step ${step.id}`);
    const stepSkillIds = step.skillIds.map((skillReference) => {
      const skill = availableSkills.get(skillReference);
      if (skill === undefined) reject(`Step ${step.id} binds unavailable Skill ${skillReference}`);
      return skill.id;
    });
    assertUnique(stepSkillIds, `Skill bindings for step ${step.id}`);
    assertUnique(step.requiredCapabilities, `required capabilities for step ${step.id}`);
    const constrainedUploadedSourceIds = step.sourceConstraint?.requiredUploadedSourceIds ?? [];
    const constrainedVisibleDirectoryIds = step.sourceConstraint?.requiredVisibleDirectoryIds ?? [];
    assertUnique(constrainedUploadedSourceIds, `required uploaded sources for step ${step.id}`);
    assertUnique(constrainedVisibleDirectoryIds, `required visible directories for step ${step.id}`);
    assertSourceConstraintNamespaces({
      stepId: step.id,
      requiredToolSourceIds: canonicalRequiredToolSourceIds,
      requiredUploadedSourceIds: constrainedUploadedSourceIds,
      requiredVisibleDirectoryIds: constrainedVisibleDirectoryIds,
      availableToolSourceIds: new Set((input.availableTools ?? []).flatMap((tool) => tool.source === undefined ? [] : [tool.source.id])),
      availableUploadedSourceIds: new Set(input.availableUploadedSourceIds ?? []),
      availableVisibleDirectoryIds: new Set(input.availableVisibleDirectoryIds ?? []),
      availableSkillIds: new Set(input.availableSkills.map((skill) => skill.id)),
      availableSkillNames: new Set(input.availableSkills.map((skill) => skill.name)),
    });
    const unknownUploadedSources = unknownUploadedSourceIds(constrainedUploadedSourceIds, admissibleUploads);
    if (unknownUploadedSources.length > 0) {
      reject(`Step ${step.id} requires unavailable uploaded source(s): ${unknownUploadedSources.join(", ")}`);
    }
    const unknownVisibleDirectories = unknownVisibleDirectoryIds(
      constrainedVisibleDirectoryIds,
      admissibleDirectories,
    );
    if (unknownVisibleDirectories.length > 0) {
      reject(`Step ${step.id} requires unavailable visible directory(s): ${unknownVisibleDirectories.join(", ")}`);
    }
    if (!recoveryPlan && step.role === "repair") {
      reject(`Initial OutcomePlan cannot contain repair leaf ${step.id}`);
    }
    if (step.evidenceContract !== undefined) assertEvidenceContract(step.id, step.evidenceContract);
    let evidenceContract = normalizeEvidenceContract(step.evidenceContract);
    // A selected input, source capability or source-provider Skill identifies the acquisition method.
    // Compile the task's minimum provenance requirement from that declaration,
    // rather than asking the model to repeat a receipt in its draft. This is
    // an evidence obligation, never a claim that the source has been read.
    const needsSourceEvidence = (localMethods || selectedSourceEvidence.has(step.id)) && taskIntent.sourceNeed !== undefined
      && taskIntent.sourceNeed !== "none" && !reusesSourceEvidence(step) && !hasDependencySource(step);
    if (kind === "leaf" && (constrainedUploadedSourceIds.length > 0 || needsSourceEvidence)
      && !evidenceContract?.requiredKinds.includes("source_summary")) {
      evidenceContract = { requiredKinds: [...new Set([...(evidenceContract?.requiredKinds ?? []),
        "source_summary" as const])],
        caveatPolicy: evidenceContract?.caveatPolicy ?? "mark_unverified_facts" };
    }
    if (step.dependencies.includes(step.id)) reject(`Step ${step.id} cannot depend on itself`);
    for (const dependency of step.dependencies) {
      if (!stepIdSet.has(dependency)) reject(`Step ${step.id} has unknown dependency ${dependency}`);
    }
    if (step.parentId !== undefined && !stepIdSet.has(step.parentId)) {
      reject(`Step ${step.id} has unknown parent ${step.parentId}`);
    }
    if (kind === "milestone") {
      if (step.requiredCapabilities.length > 0) {
        reject(`Milestone ${step.id} cannot require execution capabilities; refine it into leaf steps first`);
      }
      if (refinementState === "not_refinable") {
        reject(`Milestone ${step.id} must be refinable`);
      }
    }
    const targetIds = normalizeTargetIdsForStep(step, canonicalTargets);
    const relatedTargetIds = [...new Set([ ...targetIds, ...roundSupportTargetIds(roundScope), ...proposal.steps
      .filter((candidate) => dependsOnStep(candidate.id, step.id, proposal.steps))
      .flatMap((candidate) => normalizeTargetIdsForStep(candidate, canonicalTargets)) ])];
    // A Run may own both workspace artifacts and a final conversational
    // explanation.  The aggregate TaskIntent describes the Run, while a leaf
    // owns only the targets named here.  Do not make a conversation-only
    // summary satisfy file receipts merely because a sibling leaf writes one.
    const stepTaskIntent = deliveryIntentForStep(targetIds, canonicalTargets, taskIntent);
    const fileProducingStep = kind === "leaf" && requiresFileProduction(step, stepTaskIntent);
    const artifactTargets = normalizeArtifactTargetsForStep({
      step,
      taskSemantics,
    });
    if (!canProduceFiles && fileProducingStep) {
      reject(
        `Step ${step.id} requires file or artifact production, but no file-producing Tool is available in this Run; obtain an authorized file-producing method before proposing this delivery`,
        { blockingIssues: [{ code: "FINAL_CAPABILITY_UNAVAILABLE", capability: "file_production", deferrable: false }],
          planDiagnostics: [planDiagnostic("execution", step.requiredCapabilities, "a file-producing method authorized by the Run")] },
      );
    }
    evidenceContract = normalizeWorkspaceArtifactEvidenceContract({
      contract: evidenceContract,
      terminalLeaf: kind === "leaf" && !dependedOnStepIds.has(step.id),
      fileProducingStep,
      taskIntent: stepTaskIntent,
    });
    const requiredCapabilities = new Set(step.requiredCapabilities);
    if (kind === "leaf" && stepSkillIds.length > 0) requiredCapabilities.add("skill_instruction_load");
    const completionEvidenceContract = normalizeCompletionEvidenceContract(
      step.role,
      evidenceContract,
      stepTaskIntent,
    );
    const completionCriteria = [...ensureArtifactDeliverySuccessCriteria(
      normalizeCompletionSuccessCriteria(step.role, step.successCriteria, stepTaskIntent),
      completionEvidenceContract,
    )];
    if (roundScope?.kind === "prerequisite" || roundScope?.kind === "exploration") completionCriteria.push({
      id: "round_completion", description: `${roundScope.purpose}: ${roundScope.completionBoundary}. Preserve sources and unresolved questions for ${roundScope.continuation}.`,
      source: "planner", verification: "model_judged", blocking: true,
    });
    if (roundScope?.kind === "exploration") completionCriteria.push({
      id: "round_progress", description: "The local result supplies a meaningful observation or concrete reusable work product that can change the next planning decision. Compare any relevant previously published Round Results using their authorized reader; new Step/Result IDs, timestamps, paraphrases, or another equivalent draft do not establish progress. A supported conclusion excluding an infeasible method can be progress. Preserve uncertainty when the observation cannot decide the next action.",
      source: "planner", verification: "model_judged", blocking: true,
    });
    const targetCriteria = deliveryTargetSuccessCriteria(targetIds, canonicalTargets);
    normalizeCompletionCapabilities(step.role, requiredCapabilities, stepTaskIntent);
    const criteria: SuccessCriterion[] = inheritTargetRequirements([...completionCriteria, ...targetCriteria], targetIds, input.canonicalState).map((criterion) => {
      const runtimeCondition = criterion.targetId !== undefined
        || ARTIFACT_DELIVERY_EVIDENCE_KINDS.has(criterion.id) || criterion.id === "delivery_receipt"
        || step.role === "fact_acquisition" && SOURCE_GROUNDING_EVIDENCE_KINDS.has(criterion.id as EvidenceKind);
      const bound = admitCriterionBasis(criterion, input.canonicalState, relatedTargetIds, runtimeCondition);
      return { ...bound, blocking: bound.basis?.kind === "execution_method" ? false
        : criterion.blocking ?? criterionBlocksCompletion(criterion.id, step, stepTaskIntent) };
    });
    for (const skillId of stepSkillIds) {
      if (!selectedSet.has(skillId)) reject(`Step ${step.id} binds unselected Skill ${skillId}`);
      const skill = availableSkills.get(skillId);
      if (skill === undefined) reject(`Step ${step.id} binds unavailable Skill ${skillId}`);
      boundSkillIds.add(skillId);
      const dependencies = capabilitiesRequiredBySkill(skill);
      const missingMethods = unsatisfiedToolCapabilities(dependencies,
        input.availableToolNames, input.availableTools, canonicalRequiredToolSourceIds);
      if (missingMethods.length) reject(`Skill ${skill.id} requires unavailable operations: ${missingMethods.join(", ")}. Check registration, discovery and current authorization or select another method.`, {
        planDiagnostics: [planDiagnostic("leaves[" + proposal.steps.indexOf(step) + "].execution", skillId,
          "Select a method with authorized dependencies. Missing: " + missingMethods.join(", "))],
        blockingIssues: missingMethods.map(capability => ({ code: "SKILL_OPERATION_UNAVAILABLE", skillId, capability, deferrable: false })),
      });
      for (const capability of dependencies) requiredCapabilities.add(capability);
      for (const executor of skill.executionEntrypoints ?? []) for (const action of executor.actions) {
        const operationId = skillOperationCapabilityId(skill.id, executor.id, action.id);
        if (!requiredCapabilities.has(operationId)) continue;
        const requiredOutputs = (action.deliveryOutputs ?? []).filter(slot => slot.required);
        if (!canBindSkillDeliveryOutputs(action, artifactTargets)) reject(`Operation ${operationId} requires an admitted ${requiredOutputs.map(slot => slot.format ?? slot.kind).join(", ")} output. Select another method; method selection cannot create a user file obligation.`, {
          planDiagnostics: [planDiagnostic("leaves[" + proposal.steps.indexOf(step) + "].execution", operationId, "Select a method whose required outputs match the current delivery targets.")],
        });
      }
    }
    // Registration and producer receipts establish ordinary file facts.
    // Bind a verifier for an admitted check that calls for independent evidence.
    const verifier = availableCapabilities.find(capability => capability.id === "artifact_acceptance");
    if (kind === "leaf" && verifier && (completionEvidenceContract?.requiredKinds.some(kind =>
      !WORKSPACE_ARTIFACT_DELIVERY_FACTS.includes(kind) && ARTIFACT_DELIVERY_EVIDENCE_KINDS.has(kind)
      && verifier.produces.includes(kind)) || criteria.some(criterion =>
      criterion.blocking !== false && (criterion.verification !== "model_judged" || criterion.checksRequired === true)
      && (criterion.checks ?? checksForEvidenceKind(criterion.id)).some(check => !WORKSPACE_ARTIFACT_DELIVERY_FACTS.some(kind => kind === check)
        && verifier.artifactVerification?.some(capability => capability.readiness === "ready" && capability.checks.includes(check)))))) {
      requiredCapabilities.add(verifier.id);
    }
    if (criteria.length === 0) reject(`Step ${step.id} has no success criteria`);
    assertUnique(criteria.map((criterion) => criterion.id), `criteria for step ${step.id}`);
    const sourceConstraint = deriveRuntimeSourceConstraint({
      proposalConstraint: step.sourceConstraint,
      requiredToolSourceIds: canonicalRequiredToolSourceIds,
      selectedSourceMethods: localMethods ? [{ sourceIds: canonicalRequiredToolSourceIds }] : selectedSourceMethods.get(step.id) ?? [],
    });
    const constrainedToolSourceIds = sourceConstraint?.requiredToolSourceIds ?? [];
    assertSourceConstraintNamespaces({
      stepId: step.id,
      requiredToolSourceIds: constrainedToolSourceIds,
      requiredUploadedSourceIds: constrainedUploadedSourceIds,
      requiredVisibleDirectoryIds: constrainedVisibleDirectoryIds,
      availableToolSourceIds: new Set((input.availableTools ?? []).flatMap((tool) => tool.source === undefined ? [] : [tool.source.id])),
      availableUploadedSourceIds: new Set(input.availableUploadedSourceIds ?? []),
      availableVisibleDirectoryIds: new Set(input.availableVisibleDirectoryIds ?? []),
      availableSkillIds: new Set(input.availableSkills.map((skill) => skill.id)),
      availableSkillNames: new Set(input.availableSkills.map((skill) => skill.name)),
    });
    const unknownToolSources = unknownToolSourceIds(constrainedToolSourceIds, input.availableTools ?? []);
    if (unknownToolSources.length > 0) {
      reject(`Step ${step.id} requires unavailable ToolSource(s): ${unknownToolSources.join(", ")}`);
    }
    if (step.fileInputIds !== undefined && (kind !== "leaf" || !Array.isArray(step.fileInputIds) ||
        !step.fileInputIds.length || new Set(step.fileInputIds).size !== step.fileInputIds.length ||
        step.fileInputIds.some(id => !fileIds.includes(id)))) {
      const index = input.proposal.steps.findIndex(item => item.id === step.id);
      reject("Only leaves with a selected original can consume it", { planDiagnostics: [
        { ...planDiagnostic("leaves[" + index + "].inputs", step.fileInputIds, "Omit this unavailable selection"), removable: true },
      ] });
    }
    const boundSkills = stepSkillIds.map(id => availableSkills.get(id)!);
    const eligibleTools = input.availableTools?.filter(tool => activationPrerequisiteMet(tool, boundSkills));
    const executionBinding = (localMethods ? createGoalStepExecutionBinding : createStepExecutionBinding)({
      state: input.canonicalState,
      availableSkills: input.availableSkills,
      step: { ...step, ...(step.id === implicitConsumer && { fileInputIds: remaining }), targetIds, sourceConstraint, requiredCapabilities: [...requiredCapabilities,
        // A concrete upload constraint owns a source channel, even when a
        // repair changes its authoring method to workspace tools.
        ...(constrainedUploadedSourceIds.length > 0 && availableCapabilities.some(capability => capability.id === "uploaded_source_read")
          ? ["uploaded_source_read"] : []),
      ] },
      artifactTargets,
      availableToolNames: input.availableToolNames,
      ...(eligibleTools === undefined ? {} : { availableTools: eligibleTools }),
      availableCapabilities,
      evidenceContract: completionEvidenceContract,
    });
    const capabilityById = new Map(availableCapabilities.map((capability) => [capability.id, capability]));
    if (constrainedUploadedSourceIds.length > 0 && !uploadReader((input.availableTools ?? [])
        .filter(tool => executionBinding.resolvedToolNames.includes(tool.name) && input.availableToolNames.has(tool.name)))) {
      // A Result ID alone cannot prove that it covers this concrete source.
      // Keep the authorized route available; valid inputs still avoid rereads.
      reject(`Step ${step.id} requires uploaded sources without an authorized upload reader`);
    }
    const unboundSourceProviderCapabilities = executionBinding.requiredCapabilities.flatMap((capabilityId) => {
      const capability = capabilityById.get(capabilityId);
      if (capability?.category !== "skill_operation") return [];
      const declaringSkillId = skillIdFromOperationCapabilityId(capabilityId);
      if (declaringSkillId === undefined || stepSkillIds.includes(declaringSkillId)) return [];
      return [{ capabilityId, declaringSkillId }];
    });
    if (unboundSourceProviderCapabilities.length > 0) {
      reject(
        `Step ${step.id} requires source-provider capability(ies) without binding the declaring Skill: ${unboundSourceProviderCapabilities
          .map((item) => `${item.capabilityId} (Skill ${item.declaringSkillId})`)
          .join(", ")}`,
      );
    }
    const unknownCapabilities = unknownPlanningCapabilities(
      executionBinding.requiredCapabilities,
      input.availableTools,
      availableCapabilities,
    );
    if (unknownCapabilities.length > 0) {
      reject(`Step ${step.id} requires unknown capabilities: ${unknownCapabilities.join(", ")}`);
    }
    const unsatisfiedCapabilities = unsatisfiedToolCapabilities(
      executionBinding.requiredCapabilities,
      input.availableToolNames,
      eligibleTools,
      executionBinding.requiredToolSourceIds,
    );
    if (unsatisfiedCapabilities.length > 0) {
      const message = `Step ${step.id} requires capabilities that cannot be satisfied by this Run: ${unsatisfiedCapabilities.join(", ")}`;
      if (!stepSkillIds.length) reject(message);
      reject(message, {
        planDiagnostics: [planDiagnostic("leaves[" + input.proposal.steps.findIndex(item => item.id === step.id) + "].execution",
          unsatisfiedCapabilities, "Select an authorized provider with matching Skill version and available prerequisites.")],
      });
    }
    const unresolvedSourceIds = unresolvedToolSourceIds(
      executionBinding.requiredToolSourceIds ?? [],
      executionBinding.resolvedToolNames,
      input.availableTools ?? [],
    );
    const unavailableSources = unresolvedSourceIds;
    if (unavailableSources.length > 0) {
      reject(`Step ${step.id} constrains ToolSource(s) without a resolved Tool: ${unavailableSources.join(", ")}`);
    }
    const {
      evidenceContract: _proposalEvidenceContract,
      sourceConstraint: _proposalSourceConstraint,
      targetIds: _proposalTargetIds,
      fileInputIds: _proposalFileInput,
      ...stepWithoutEvidenceContract
    } = withoutLegacyRequiredFacts(step);
    return {
      ...stepWithoutEvidenceContract,
      ...(sourceConstraint === undefined ? {} : { sourceConstraint }),
      targetIds,
      kind,
      position,
      skillIds: stepSkillIds,
      refinementState,
      requiredCapabilities: executionBinding.requiredCapabilities,
      executionBinding,
      ...(completionEvidenceContract === undefined ? {} : { evidenceContract: completionEvidenceContract }),
      successCriteria: criteria,
      status: "pending",
    };
  });

  const admittedSteps = normalizeDependencyEvidenceReuse(steps, new Set(retainedIds), scopedReusableKinds);
  if (delivery && directories.length) {
    const assigned = new Set(admittedSteps.filter(step => step.kind === "leaf" && step.retiredAt === undefined)
      .flatMap(step => step.executionBinding.requiredVisibleDirectoryIds ?? []));
    const missing = directories.filter(id => !assigned.has(id));
    if (missing.length) reject("Delivery work omits selected directories", { planDiagnostics: [
      planDiagnostic("leaves[].inputs", undefined, "Assign each visible_directory to a consuming leaf: " + missing.join(", ")),
    ] });
  }
  if (peers.length && delivery) {
    const covered = new Set(admittedSteps.filter(step => step.kind === "leaf" && step.retiredAt === undefined)
      .flatMap(step => step.executionBinding.inputResultRefs?.map(ref => ref.resultId) ?? []));
    const missing = peers.filter(ref => !covered.has(ref.resultId));
    if (missing.length) reject("Delivery work omits selected Result inputs", { planDiagnostics: [
      { ...planDiagnostic("leaves[].inputs", undefined, "Bind each selected Result to its consuming leaf: " +
        missing.map(ref => ref.resultId).join(", ")), code: "REQUIRED_RESULT_MISSING", stage: "admission" },
    ] });
  }
  if (selectedUploads?.length && delivery) {
    const bound = new Set(admittedSteps.filter(step => step.kind === "leaf" && step.retiredAt === undefined)
      .flatMap(step => step.executionBinding.requiredUploadedSourceIds ?? []));
    const inputs = new Set(admittedSteps.filter(step => step.kind === "leaf" && step.retiredAt === undefined)
      .flatMap(step => step.executionBinding.inputResultRefs?.map(ref => ref.resultId) ?? []));
    for (const receipt of input.reusableResultEvidence ?? []) {
      if (receipt.uploadedSourceId && inputs.has(receipt.result.resultId)) bound.add(receipt.uploadedSourceId);
    }
    const missing = selectedUploads.filter(id => !bound.has(id));
    if (missing.length) reject(`Delivery work omits selected uploaded input(s): ${missing.join(", ")}`,
      input.proposal.replan ? { planDiagnostics: [{ ...planDiagnostic("leaves[].inputs", undefined,
        `Cover ${missing.join(", ")} via an authorized uploaded_source input or a Result carrying its source receipt.`),
        code: "REQUIRED_UPLOAD_MISSING", stage: "admission" }] } : undefined);
  }
  assertDeliveryTargetCoverage(admittedSteps, canonicalTargets, acceptedTargetIds, new Set(retainedIds), roundScope?.kind === "exploration");
  assertArtifactTargetCoverage(admittedSteps, taskSemantics, ownedTargetIds, acceptedTargetIds);
  assertStructuredCapabilitiesMatchTaskSemantics(admittedSteps, taskSemantics);
  if (!localMethods) assertRequiredSourceGrounding(
    admittedSteps,
    { evidenceDemand: taskIntent.sourceNeed },
    availableCapabilities,
    [...scopedReusableKinds.values()].some(kinds => kinds.some(kind => SOURCE_GROUNDING_EVIDENCE_KINDS.has(kind))),
  );
  const contractedSteps = admittedSteps.map(step => {
    if (step.kind !== "leaf") return step;
    const previous = step.executionBinding.evaluationContract;
    if (retainedIds.includes(step.id) && previous !== undefined) {
      assertGoalEvaluationContract(previous, step.successCriteria, step.executionBinding.artifactTargets ?? [], input.canonicalState, step.id);
      return step;
    }
    const capabilities = [...builtinArtifactVerificationCapabilities(), ...availableCapabilities.flatMap(capability => capability.artifactVerification ?? [])];
    const evaluationContract = compileGoalEvaluationContract({ state: input.canonicalState, criteria: step.successCriteria,
      targets: step.executionBinding.artifactTargets ?? [], capabilities });
    return { ...step, executionBinding: { ...step.executionBinding, evaluationContract } };
  });
  for (const step of contractedSteps) {
    assertEvidenceContractIsProducible({
      stepId: step.id,
      replanIndex: input.proposal.steps.findIndex(candidate => candidate.id === step.id),
      role: step.role,
      hasFileTarget: (step.executionBinding.artifactTargets?.length ?? 0) > 0,
      evidenceContract: step.evidenceContract,
      requiredCapabilities: step.executionBinding.requiredCapabilities,
      evidenceProducers: step.executionBinding.evidenceProducers,
      availableCapabilities,
    });
  }
  for (const skillId of selectedSet) {
    const selectedRole = selectedRoleBySkillId.get(skillId);
    const nonExecutingRecoveryRole = recoveryPlan
      && (selectedRole === "source_provider" || selectedRole === "support" || selectedRole === "qa");
    if (!nonExecutingRecoveryRole && !boundSkillIds.has(skillId)) {
      reject(`Selected Skill ${skillId} is not bound to any Plan step`);
    }
  }
  // A user-named Skill is an execution requirement, not merely an available
  // catalog entry. Enforce it on the initial whole-goal Plan; prerequisite
  // Rounds and recovery patches have their own scoped execution contracts.
  if (!recoveryPlan && (roundScope === undefined || roundScope.kind === "exploration")) {
    const required = (input.canonicalState.intent.turnResolution?.requiredCapabilityReferences ?? [])
      .filter((item) => item.kind === "skill");
    for (const reference of required) {
      const skill = availableSkills.get(reference.reference);
      if (skill === undefined) reject(`User-required Skill ${reference.reference} is unavailable for this Plan`);
      if (roundScope?.kind !== "exploration" && !boundSkillIds.has(skill.id)) reject(`Plan does not bind user-required Skill ${skill.id} to a concrete step`);
    }
  }
  if (admittedSteps.every((step) => step.kind !== "leaf")) {
    reject("Plan must contain at least one executable leaf step");
  }
  const requiredToolSourceIds = new Set(canonicalRequiredToolSourceIds);
  if (requiredToolSourceIds.size > 0) {
    const boundToolSourceIds = new Set([...admittedSteps.flatMap((step) => step.executionBinding.requiredToolSourceIds ?? []), ...consumedToolSources]);
    const missingToolSourceIds = [...requiredToolSourceIds].filter((sourceId) => !boundToolSourceIds.has(sourceId));
    if (missingToolSourceIds.length > 0) {
      reject(`Plan does not bind user-required ToolSource(s): ${missingToolSourceIds.join(", ")}`, {
        planningDiagnostic: {
          schema: "agentloop.planningDiagnostic/v1",
          kind: "missing_tool_source_binding",
          requiredSourceIds: missingToolSourceIds,
          boundSourceIds: [...boundToolSourceIds].sort(),
          eligibleStepIds: admittedSteps.filter((step) => step.role === "fact_acquisition").map((step) => step.id),
        },
      });
    }
  }
  assertParentTree(admittedSteps);
  assertAcyclic(admittedSteps);
  const admission = planningAdmission(input.canonicalState, roundScope?.kind === "exploration", contractedSteps.filter(step => step.kind === "leaf" && step.retiredAt === undefined).map(step => step.id));
  const now = input.now ?? Date.now();
  return {
    id: randomUUID(),
    runId: input.runId,
    version: 1,
    goal: canonicalTaskGoal(input.canonicalState.intent),
    selectedSkillIds,
    ...(roundScope === undefined ? {} : { roundScope }),
    ...(admission === undefined ? {} : { admission }),
    canonicalStateRef: canonicalRunStateRef(input.canonicalState),
    ...(resultBindings.length === 0 ? {} : { resultBindings }),
    status: "admitted",
    steps: contractedSteps,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * A visible directory is an authorization boundary, not a declaration that
 * its contents are tables.  Reject a direct/ad-hoc Plan that attempts to
 * bind a table extractor after Runtime semantics identified the input as a
 * document corpus.  Normal Planner flow removes this incompatible binding;
 * Admission keeps the invariant fail-closed for every other caller.
 */
function assertStructuredCapabilitiesMatchTaskSemantics(
  steps: readonly PlanStep[],
  taskSemantics: StructuredTaskUnderstanding | undefined,
): void {
  if (taskSemantics === undefined) return;
  const policy = taskEvidencePolicyForTaskUnderstanding(taskSemantics);
  if (policy.sourceShape !== "document_corpus") return;
  const incompatible = steps.filter((step) => step.executionBinding.requiredCapabilities.some((capability) =>
    capability === "visible_table_extraction"
    || capability === "uploaded_table_extraction"
    || capability === "workspace_structured_artifact_read",
  ));
  if (incompatible.length === 0) return;
  reject(
    `Document-corpus task semantics cannot bind structured extraction capabilities: ${incompatible.map((step) => step.id).join(", ")}`,
  );
}

function assertSourceConstraintNamespaces(input: {
  readonly stepId: string;
  readonly requiredToolSourceIds: readonly string[];
  readonly requiredUploadedSourceIds: readonly string[];
  readonly requiredVisibleDirectoryIds: readonly string[];
  readonly availableToolSourceIds: ReadonlySet<string>;
  readonly availableUploadedSourceIds: ReadonlySet<string>;
  readonly availableVisibleDirectoryIds: ReadonlySet<string>;
  readonly availableSkillIds: ReadonlySet<string>;
  readonly availableSkillNames: ReadonlySet<string>;
}): void {
  const uploaded = new Set(input.requiredUploadedSourceIds);
  const toolSources = new Set(input.requiredToolSourceIds);
  const visibleDirectories = new Set(input.requiredVisibleDirectoryIds);
  const uploadedInToolSources = [...toolSources].filter((id) => uploaded.has(id) || input.availableUploadedSourceIds.has(id));
  const uploadedInDirectories = [...visibleDirectories].filter((id) => uploaded.has(id) || input.availableUploadedSourceIds.has(id));
  const toolSourceInUploads = [...uploaded].filter((id) => toolSources.has(id) || input.availableToolSourceIds.has(id));
  const toolSourceInDirectories = [...visibleDirectories].filter((id) => toolSources.has(id) || input.availableToolSourceIds.has(id));
  const directoryInUploads = [...uploaded].filter((id) => visibleDirectories.has(id) || input.availableVisibleDirectoryIds.has(id));
  const directoryInToolSources = [...toolSources].filter((id) => visibleDirectories.has(id) || input.availableVisibleDirectoryIds.has(id));
  const skillIdentities = [...new Set([
    ...input.requiredToolSourceIds,
    ...input.requiredUploadedSourceIds,
    ...input.requiredVisibleDirectoryIds,
  ])].filter((id) => input.availableSkillIds.has(id) || input.availableSkillNames.has(id));
  if (skillIdentities.length > 0) {
    reject(`Step ${input.stepId} uses Skill ID(s) or Skill name(s) in sourceConstraint: ${skillIdentities.join(", ")}; bind Skills through skillIds and source-provider capabilities, not resource IDs`);
  }
  if (uploadedInToolSources.length > 0 || toolSourceInUploads.length > 0) {
    reject(`Step ${input.stepId} mixes uploaded source IDs with required ToolSource IDs; bind uploaded files only through requiredUploadedSourceIds`);
  }
  if (uploadedInDirectories.length > 0 || directoryInUploads.length > 0) {
    reject(`Step ${input.stepId} mixes uploaded source IDs with required visible directory IDs; bind uploaded files only through requiredUploadedSourceIds`);
  }
  if (toolSourceInDirectories.length > 0 || directoryInToolSources.length > 0) {
    reject(`Step ${input.stepId} mixes ToolSource IDs with visible directory IDs; keep sourceConstraint namespaces separate`);
  }
}

/**
 * A Planner describes capability demand, not the Host implementation chosen
 * to satisfy it. Preserve concrete Runtime-issued input identities from the
 * proposal, then derive external ToolSource bindings only from the current
 * Host capability catalog and a source explicitly required by the user.
 *
 * This deliberately ignores model-authored tool_source values. They are
 * transport/provenance hints, not authorization: accepting them would let a
 * historical MCP name leak from an acquisition leaf into downstream
 * producers. The admitted execution binding is the sole durable authority.
 */
function deriveRuntimeSourceConstraint(input: {
  readonly proposalConstraint: PlanStep["sourceConstraint"] | undefined;
  readonly requiredToolSourceIds: readonly string[];
  readonly selectedSourceMethods: readonly { readonly sourceIds: readonly string[] }[];
}): PlanStep["sourceConstraint"] | undefined {
  const explicitlyRequiredSourceIds = new Set(input.requiredToolSourceIds);
  const requiredToolSourceIds = new Set(input.selectedSourceMethods.flatMap(method =>
    method.sourceIds.filter(sourceId => explicitlyRequiredSourceIds.has(sourceId))));
  const requiredUploadedSourceIds = input.proposalConstraint?.requiredUploadedSourceIds ?? [];
  const requiredVisibleDirectoryIds = input.proposalConstraint?.requiredVisibleDirectoryIds ?? [];
  if (
    requiredToolSourceIds.size === 0
    && requiredUploadedSourceIds.length === 0
    && requiredVisibleDirectoryIds.length === 0
  ) return undefined;
  return {
    ...(requiredToolSourceIds.size === 0 ? {} : { requiredToolSourceIds: [...requiredToolSourceIds] }),
    ...(requiredUploadedSourceIds.length === 0 ? {} : { requiredUploadedSourceIds }),
    ...(requiredVisibleDirectoryIds.length === 0 ? {} : { requiredVisibleDirectoryIds }),
  };
}

function assertRuntimeResultBindings(bindings: readonly RuntimeResultBinding[]): void {
  const identities = new Set<string>();
  for (const binding of bindings) {
    const parsed = parseRuntimeResultBinding(binding);
    if (parsed === undefined || parsed.relation === "dependency") reject("Plan has an invalid Runtime Result input binding");
    const result = parsed.result;
    const identity = `${binding.relation}:${result.resultId}`;
    if (identities.has(identity)) reject("Plan has duplicate Runtime Result input bindings");
    identities.add(identity);
  }
}


function assertRequiredSourceGrounding(
  steps: readonly PlanStep[],
  taskIntent: {
    readonly evidenceDemand?: "none" | "lookup_lite" | "source_grounded" | "strict_user_source";
  } | undefined,
  availableCapabilities: readonly PlanningCapability[],
  selectedSourceEvidence = false,
): void {
  if (taskIntent?.evidenceDemand === undefined || taskIntent.evidenceDemand === "none") return;
  if (selectedSourceEvidence) return;
  const capabilityById = new Map(availableCapabilities.map((capability) => [capability.id, capability]));
  const grounded = steps.some((step) => {
    const requiredKinds = step.evidenceContract?.requiredKinds.filter((kind) => SOURCE_GROUNDING_EVIDENCE_KINDS.has(kind)) ?? [];
    if (requiredKinds.length === 0) return false;
    const producedKinds = new Set(step.requiredCapabilities.flatMap((id) => capabilityById.get(id)?.produces ?? []));
    return requiredKinds.some((kind) => producedKinds.has(kind));
  });
  if (!grounded) {
    throw new AppError("PLAN_NOT_ADMITTED", `Plan for ${taskIntent.evidenceDemand} work must bind a capability that produces required source-grounding evidence`, 422, {
      sourceGrounding: { evidenceDemand: taskIntent.evidenceDemand,
        // Preserve the legacy diagnostic shape; v2 repair consumes the
        // separate minimum and source-method views below.
        requiredEvidenceKinds: [...SOURCE_GROUNDING_EVIDENCE_KINDS],
        availableProducers: availableCapabilities.filter(capability => capability.produces.some(kind => SOURCE_GROUNDING_EVIDENCE_KINDS.has(kind)))
          .map(capability => ({ id: capability.id, produces: capability.produces })),
        minimumEvidenceKinds: ["source_summary"],
        sourceMethods: availableCapabilities.filter(capability => capability.produces.includes("source_summary"))
          .map(capability => ({ id: capability.id, produces: ["source_summary"],
            ...(capability.sourceIds === undefined ? {} : { sourceIds: capability.sourceIds }) })),
      },
    });
  }
}

/** Close only prerequisites shared by every viable provider. Resolve all
 * forced bindings before asking the method owner about ambiguous providers. */
function bindActivationPrerequisites(input: Parameters<typeof admitPlan>[0], steps: PlanProposal["steps"]): PlanProposal {
  let proposal = bindRequiredSkillCompanions({ ...input.proposal, steps }, input.availableSkills);
  const tools = input.availableTools?.filter(tool => input.availableToolNames.has(tool.name)) ?? [];
  if (!tools.some(tool => tool.requiresSkillActivation)) return proposal;
  const skills = buildSkillReferenceMap(input.availableSkills);
  const sources = input.canonicalState.intent.requiredToolSourceIds;
  const named = resolveCapabilityRequirements(input.canonicalState.intent.turnResolution?.requiredCapabilityReferences ?? [], [], tools);
  // Each pass adds at least one authorized Skill to a new leaf or terminates.
  for (;;) {
    const selected = new Set(proposal.selectedSkillIds);
    let changed = false;
    let conflict: { index: number; requirement: string; choices: string[] } | undefined;
    const next = proposal.steps.map(step => {
      const index = input.proposal.steps.findIndex(item => item.id === step.id);
      if (index < 0 || (step.kind ?? "leaf") !== "leaf") return step;
      const bound = new Set(step.skillIds.map(id => skills.get(id)?.id ?? id));
      const extra = new Set<string>();
      const requireProvider = (requirement: string, providers: PlanningToolSummary[]) => {
        if (!providers.length || providers.some(tool => !tool.requiresSkillActivation)) return;
        const choices = [...new Set(providers.filter(tool => activationPrerequisiteMet(tool, input.availableSkills))
          .map(tool => tool.requiresSkillActivation!.skillId))];
        if (choices.some(id => bound.has(id))) return;
        if (choices.length === 1) extra.add(choices[0]!);
        else conflict ??= { index, requirement, choices };
      };
      const capabilities = new Set([...step.requiredCapabilities,
        ...input.availableSkills.filter(skill => bound.has(skill.id)).flatMap(skillToolRequirements)]);
      for (const id of capabilities) {
        if (id === "authorized_tool_use" || id === "skill_instruction_load") continue;
        const names = new Set(resolveToolNamesForCapabilities([id], input.availableToolNames, tools, sources));
        const providers = tools.filter(tool => names.has(tool.name));
        requireProvider(id, providers);
      }
      // A source-free provider cannot satisfy an explicit source binding.
      for (const source of sources) requireProvider(source, tools.filter(tool => tool.source?.id === source
        && tool.capabilities?.some(capability => capabilities.has(capability.id))));
      if (step.targetIds?.length && Object.values(input.canonicalState.targets)
        .every(target => target.status === "accepted" || step.targetIds!.includes(target.targetId))) {
        for (const name of named.toolNames) requireProvider(name, tools.filter(tool => tool.name === name));
      }
      if (!extra.size) return step;
      changed = true;
      for (const id of extra) if (![...selected].some(ref => skills.get(ref)?.id === id)) selected.add(id);
      return { ...step, skillIds: [...step.skillIds, ...extra] };
    });
    if (!changed) {
      if (conflict) {
        const expected = conflict.choices.length
          ? "Select the providing Skill for " + conflict.requirement + " from " + conflict.choices.join(", ")
          : "Select another authorized method. No matching Skill version for " + conflict.requirement;
        reject(expected, { planDiagnostics: [planDiagnostic("leaves[" + conflict.index + "].execution", conflict.requirement, expected)] });
      }
      return proposal;
    }
    proposal = bindRequiredSkillCompanions({ ...proposal, selectedSkillIds: [...selected], steps: next }, input.availableSkills);
  }
}

/**
 * A primary Skill's declared companions are part of its execution contract,
 * not a Planner hint.  Normalize them before every Admission pass so preview
 * Admission and persisted Admission evaluate the same Skill graph.
 */
export function bindRequiredSkillCompanions(
  proposal: PlanProposal,
  availableSkills: readonly PrivateSkill[],
): PlanProposal {
  const skillByName = new Map(availableSkills.map((skill) => [skill.name, skill]));
  const skillById = new Map(availableSkills.map((skill) => [skill.id, skill]));
  const selected = new Set(proposal.selectedSkillIds);
  const roles = [...(proposal.selectedSkillRoles ?? [])];
  let steps = proposal.steps;
  const pending = [...selected];

  for (let parentId = pending.shift(); parentId !== undefined; parentId = pending.shift()) {
    const parent = skillById.get(parentId);
    if (parent === undefined) continue;
    for (const requiredName of parent.agentLoop?.requiredSkillNames ?? []) {
      const companion = skillByName.get(requiredName);
      if (companion === undefined) reject(`Skill ${parent.name} requires unavailable Skill ${requiredName}`);
      if (!selected.has(companion.id)) {
        selected.add(companion.id);
        pending.push(companion.id);
      }
      if (!roles.some((role) => role.skillId === companion.id)) {
        roles.push({
          skillId: companion.id,
          role: companion.agentLoop?.roles.includes("source_provider") === true ? "source_provider" : "primary_builder",
          reason: `Required by selected Skill ${parent.name}.`,
        });
      }
      const databaseProvider = companion.agentLoop?.sourceKinds.includes("database") === true;
      steps = steps.map((step) => {
        if (!step.skillIds.includes(parent.id)) return step;
        return {
          ...step,
          skillIds: step.skillIds.includes(companion.id) ? step.skillIds : [...step.skillIds, companion.id],
          requiredCapabilities: databaseProvider
            ? step.requiredCapabilities.filter((capability) => capability !== "external_api_call" && capability !== "web_research")
            : step.requiredCapabilities,
        };
      });
    }
  }
  return {
    ...proposal,
    selectedSkillIds: [...selected],
    ...(roles.length === 0 ? {} : { selectedSkillRoles: roles }),
    steps,
  };
}

/**
 * A dependency edge transports the committed Runtime Result, including the
 * source receipts that satisfied the upstream leaf.  Requiring a downstream
 * leaf to reproduce the same receipt locally creates a false gap when its
 * evidence-producer binding correctly limits it to different tools.
 *
 * This only removes source kinds a dependency explicitly owned.  The Runtime
 * still injects the immutable upstream tool receipt into Assessment, so this
 * is evidence transport, not a prose-based or path-based fallback.  Artifact
 * target ownership is deliberately excluded: each delivery target remains
 * owned and accepted exactly once by its producing leaf.
 */
function normalizeDependencyEvidenceReuse(
  steps: readonly PlanStep[],
  retainedIds: ReadonlySet<string> = new Set(),
  selectedInputKinds: ReadonlyMap<string, readonly EvidenceKind[]> = new Map(),
): readonly PlanStep[] {
  const byId = new Map(steps.map((step) => [step.id, step]));
  return steps.map((step) => {
    if (
      retainedIds.has(step.id)
      || step.kind !== "leaf"
      || step.role === "repair" && !selectedInputKinds.has(step.id)
      || step.evidenceContract === undefined
    ) return step;
    const reusedKinds = step.evidenceContract.requiredKinds.filter((kind) =>
      REUSABLE_SOURCE_EVIDENCE_KINDS.has(kind)
      && !(step.sourceConstraint?.requiredUploadedSourceIds?.length)
      && (selectedInputKinds.get(step.id)?.includes(kind) || dependencyProvidesEvidenceKind(step.dependencies, kind, byId)),
    );
    if (reusedKinds.length === 0) return step;
    const reusedKindIds = new Set<string>(reusedKinds);
    const requiredKinds = step.evidenceContract.requiredKinds.filter((kind) => !reusedKindIds.has(kind));
    const successCriteria = step.successCriteria.filter((criterion) => !reusedKindIds.has(criterion.id));
    return {
      ...step,
      ...(requiredKinds.length === 0 ? { evidenceContract: undefined } : {
        evidenceContract: { ...step.evidenceContract, requiredKinds },
      }),
      successCriteria: successCriteria.length > 0 ? successCriteria : [{
        id: "conversation_delivery",
        description: "A complete user-facing response is returned in the conversation.",
        source: "planner",
      }],
      executionBinding: {
        ...step.executionBinding,
        evidenceKinds: requiredKinds,
        evidenceProducers: step.executionBinding.evidenceProducers.filter((producer) => requiredKinds.includes(producer.evidenceKind)),
      },
    };
  });
}

function dependencyProvidesEvidenceKind(
  dependencyIds: readonly string[],
  kind: EvidenceKind,
  byId: ReadonlyMap<string, PlanStep>,
): boolean {
  const seen = new Set<string>();
  const visit = (stepId: string): boolean => {
    if (seen.has(stepId)) return false;
    seen.add(stepId);
    const dependency = byId.get(stepId);
    if (dependency === undefined) return false;
    if (dependency.evidenceContract?.requiredKinds.includes(kind)) return true;
    return dependency.dependencies.some(visit);
  };
  return dependencyIds.some(visit);
}

function normalizeRefinementState(kind: "leaf" | "milestone", value: RefinementState | undefined): RefinementState {
  if (kind === "leaf") {
    if (value !== undefined && value !== "not_refinable") reject("Leaf steps must use refinementState not_refinable");
    return "not_refinable";
  }
  if (value === undefined) return "ready_to_refine";
  if (
    value === "pending_facts"
    || value === "ready_to_refine"
    || value === "refining"
    || value === "refined"
  ) {
    return value;
  }
  reject("Milestone steps cannot use refinementState not_refinable");
}

function assertEvidenceContract(stepId: string, contract: EvidenceContract): void {
  assertUnique([...contract.requiredKinds], `evidence kinds for step ${stepId}`);
  if (contract.requiredKinds.length === 0) {
    reject(`Step ${stepId} evidenceContract must declare at least one required kind`);
  }
  if (
    contract.caveatPolicy !== "none"
    && contract.caveatPolicy !== "mark_unverified_facts"
    && contract.caveatPolicy !== "strict_fail_on_missing_source"
  ) {
    reject(`Step ${stepId} evidenceContract has an invalid caveat policy`);
  }
}

function assertEvidenceContractIsProducible(input: {
  readonly replanIndex?: number;
  readonly stepId: string;
  readonly role?: PlanStep["role"];
  readonly hasFileTarget: boolean;
  readonly evidenceContract?: EvidenceContract;
  readonly requiredCapabilities: readonly string[];
  readonly evidenceProducers: StepExecutionBinding["evidenceProducers"];
  readonly availableCapabilities: readonly PlanningCapability[];
}): void {
  if (input.evidenceContract === undefined) return;
  const capabilityById = new Map(input.availableCapabilities.map((capability) => [capability.id, capability]));
  const boundCapabilities = input.requiredCapabilities
    .map((id) => capabilityById.get(id))
    .filter((capability): capability is PlanningCapability => capability !== undefined);
  const boundProducerKinds = new Set(input.evidenceProducers
    .filter(producer => producer.resolvedToolNames.length > 0 && capabilityById.get(producer.capabilityId)?.produces.includes(producer.evidenceKind))
    .map((producer) => producer.evidenceKind));
  const sourceProviderCapabilities = boundCapabilities.filter((capability) => capability.category === "skill_operation" && capability.sourceKinds.length > 0);
  // requiredKinds is consumed as a hard receipt gate by the execution loop.
  // An advisory success criterion cannot make that same receipt optional.
  // Validate every required producer before admitting work that cannot finish.
  const unavailable = new Set(input.evidenceContract.requiredKinds.filter((kind) =>
    TOOL_PRODUCED_EVIDENCE_KINDS.has(kind)
    && !(input.hasFileTarget && WORKSPACE_ARTIFACT_DELIVERY_FACTS.includes(kind))
    && !boundProducerKinds.has(kind),
  ));
  // A fact-acquisition leaf may combine providers only for evidence that each
  // bound provider can actually publish.  Treating their capabilities as a
  // union lets an unrelated provider make a required receipt look admissible,
  // although the executing provider cannot satisfy it at runtime.  Different
  // source evidence interfaces belong in separate fact leaves with an
  // explicit dependency instead.
  if (input.role === "fact_acquisition" && sourceProviderCapabilities.length > 0) {
    for (const kind of input.evidenceContract.requiredKinds) {
      if (
        SOURCE_PROVIDER_EVIDENCE_KINDS.has(kind)
        && SOURCE_GROUNDING_EVIDENCE_KINDS.has(kind)
        && !sourceProviderCapabilities.every((capability) => capability.produces.includes(kind))
      ) {
        unavailable.add(kind);
      }
    }
  }
  if (unavailable.size > 0) {
    const index = input.replanIndex;
    const missing = [...unavailable].sort().join(", ");
    if (index !== undefined && index >= 0) {
      const expected = `The selected method cannot produce ${missing}. Choose a capable method or omit optional receipts that the goal does not require.`;
      reject(`Step ${input.stepId} requires evidence that its bound capabilities cannot produce: ${missing}. ${expected}`, { planDiagnostics: [{
        ...planDiagnostic(`leaves[${index}].receipts`, input.evidenceContract.requiredKinds, expected),
        code: "UNPRODUCIBLE_RECEIPTS", stage: "admission",
      }] });
    }
    reject(`Step ${input.stepId} requires evidence that its bound capabilities cannot produce: ${missing}`);
  }
}

function normalizeEvidenceContract(contract: EvidenceContract | undefined): EvidenceContract | undefined {
  if (contract === undefined) return undefined;
  // Delivery is already a durable Runtime event. Keeping it in a Plan's
  // required evidence turns an audit record into a circular completion gate.
  const requiredKinds = contract.requiredKinds.filter((kind) =>
    !SKILL_QA_ONLY_EVIDENCE_KINDS.has(kind) && kind !== "delivery_receipt"
  );
  if (requiredKinds.length === 0) {
    return undefined;
  }
  return { ...contract, requiredKinds };
}

/**
 * Admission verifies the compiled proposal independently of the selected strategy.
 * Apply the same physical delivery floor without adding verification criteria
 * based on the installed tool catalog. Preserve declared checks unchanged.
 */
function normalizeWorkspaceArtifactEvidenceContract(input: {
  readonly contract: EvidenceContract | undefined;
  readonly terminalLeaf: boolean;
  readonly fileProducingStep: boolean;
  readonly taskIntent: { readonly deliverySurface?: "conversation" | "workspace_artifact"; readonly artifactKind?: string } | undefined;
}): EvidenceContract | undefined {
  if (
    !input.terminalLeaf
    || !input.fileProducingStep
    || input.taskIntent?.deliverySurface !== "workspace_artifact"
  ) return input.contract;
  return withWorkspaceArtifactDeliveryFacts(input.contract);
}

function normalizeCompletionEvidenceContract(
  role: PlanProposal["steps"][number]["role"],
  contract: EvidenceContract | undefined,
  taskIntent: { readonly deliverySurface?: "conversation" | "workspace_artifact"; readonly artifactKind?: string } | undefined,
): EvidenceContract | undefined {
  // Evidence contracts are explicit semantic requirements, not a generic
  // delivery protocol. Runtime records every delivery and Tool result for
  // audit; admission must not turn those observations into a hard criterion.
  if (contract === undefined || role === "repair") return contract;
  if (taskIntent?.deliverySurface === "conversation" && taskIntent.artifactKind === "none") {
    const requiredKinds = contract.requiredKinds.filter((kind) =>
      !ARTIFACT_DELIVERY_EVIDENCE_KINDS.has(kind) && kind !== "delivery_receipt"
    );
    return requiredKinds.length === 0 ? undefined : { ...contract, requiredKinds };
  }
  return contract;
}

/**
 * The evidence contract is the authority for completion, but recording its
 * Runtime-owned terminal checks as criteria keeps Assessment feedback and
 * recovery focused on the missing receipt rather than on model prose.
 */
function ensureArtifactDeliverySuccessCriteria(
  criteria: readonly SuccessCriterion[],
  contract: EvidenceContract | undefined,
): readonly SuccessCriterion[] {
  if (contract === undefined) return criteria;
  const requiredTerminalKinds = contract.requiredKinds.filter((kind) =>
    ARTIFACT_DELIVERY_EVIDENCE_KINDS.has(kind),
  );
  if (requiredTerminalKinds.length === 0) return criteria;
  const byId = new Map(criteria.map((criterion) => [criterion.id, criterion]));
  for (const kind of requiredTerminalKinds) {
    if (byId.has(kind)) continue;
    byId.set(kind, {
      id: kind,
      description: artifactEvidenceCriterionDescription(kind),
      source: "planner",
    });
  }
  return [...byId.values()];
}

function artifactEvidenceCriterionDescription(kind: string): string {
  switch (kind) {
    case "artifact_path": return "The requested file has an observed workspace path bound to the delivery target.";
    case "artifact_non_empty": return "The current file bound to the delivery target is non-empty.";
    case "format_matches_request": return "The declared format check establishes the requested artifact format.";
    case "artifact_openable": return "The declared openability check has evidence for the current artifact.";
    default: return "The declared artifact acceptance requirement has a current Runtime receipt.";
  }
}

function normalizeCompletionSuccessCriteria(
  role: PlanProposal["steps"][number]["role"],
  criteria: readonly SuccessCriterion[],
  taskIntent: { readonly deliverySurface?: "conversation" | "workspace_artifact"; readonly artifactKind?: string } | undefined,
): readonly SuccessCriterion[] {
  if (role === "repair") return criteria;
  if (taskIntent?.deliverySurface !== "conversation" || taskIntent.artifactKind !== "none") return criteria;
  const normalized = criteria.filter((criterion) =>
    !ARTIFACT_DELIVERY_EVIDENCE_KINDS.has(criterion.id) && criterion.id !== "delivery_receipt"
  );
  return normalized.length > 0 ? normalized : [{
    id: "conversation_delivery",
    description: "A complete user-facing response is returned in the conversation.",
    source: "planner",
  }];
}

function normalizeCompletionCapabilities(
  role: PlanProposal["steps"][number]["role"],
  capabilities: Set<string>,
  taskIntent: { readonly deliverySurface?: "conversation" | "workspace_artifact"; readonly artifactKind?: string } | undefined,
): void {
  if (role === "repair") return;
  if (taskIntent?.deliverySurface !== "conversation" || taskIntent.artifactKind !== "none") return;
  capabilities.delete("workspace_artifact_write");
  if (!capabilities.has("conversation_delivery")) capabilities.add("conversation_delivery");
}

function criterionBlocksCompletion(
  criterionId: string,
  step: PlanProposal["steps"][number],
  taskIntent: {
    readonly deliverySurface?: "conversation" | "workspace_artifact";
    readonly artifactKind?: string;
    readonly sourceNeed?: "none" | "lookup_lite" | "source_grounded" | "strict_user_source";
  } | undefined,
): boolean {
  if (criterionId === "explicit_caveats") return false;
  if (criterionId === "artifact_acceptance" || criterionId === "artifact_openable" || criterionId === "format_matches_request") return false;
  if (criterionId === "source_summary" || criterionId === "source_urls") {
    return step.role === "fact_acquisition" || taskIntent?.sourceNeed === "strict_user_source";
  }
  return true;
}

function assertParentTree(steps: readonly PlanStep[]): void {
  const byId = new Map(steps.map((step) => [step.id, step]));
  for (const step of steps) {
    if (step.parentId === undefined) continue;
    if (step.parentId === step.id) reject(`Step ${step.id} cannot be its own parent`);
    const parent = byId.get(step.parentId);
    if (parent === undefined) continue;
    if (parent.kind !== "milestone") {
      reject(`Step ${step.id} parent ${parent.id} must be a milestone`);
    }
    const seen = new Set([step.id]);
    let cursor: PlanStep | undefined = parent;
    while (cursor !== undefined) {
      if (seen.has(cursor.id)) reject(`Step ${step.id} has a cyclic parent chain`);
      seen.add(cursor.id);
      cursor = cursor.parentId === undefined ? undefined : byId.get(cursor.parentId);
    }
  }
}

function assertAcyclic(steps: readonly PlanStep[]): void {
  const dependencies = new Map(steps.map((step) => [step.id, step.dependencies]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (stepId: string): void => {
    if (visited.has(stepId)) return;
    if (visiting.has(stepId)) reject(`Plan dependency graph contains a cycle at ${stepId}`);
    visiting.add(stepId);
    for (const dependency of dependencies.get(stepId) ?? []) visit(dependency);
    visiting.delete(stepId);
    visited.add(stepId);
  };
  for (const step of steps) visit(step.id);
}

function assertUnique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) reject(`${label} must not contain duplicates`);
}

function capabilitiesRequiredBySkill(skill: PrivateSkill): string[] {
  const profiles = skill.agentLoop?.executionProfiles ?? [];
  const capabilities = new Set(skillToolRequirements(skill));
  if (profiles.includes("runtime_tool_use") && !skill.agentLoop?.requiredToolCapabilities?.length
    && !skill.agentLoop?.optionalToolCapabilities?.length) {
    reject(`Skill ${skill.id} declares runtime_tool_use without operation dependencies. Declare workflow.requiredToolCapabilities or workflow.optionalToolCapabilities.`);
  }
  return [...capabilities];
}



export function hasFileProducer(tools: readonly PlanningToolSummary[]): boolean {
  // Reading/verifying a path and materializing an internal extraction both
  // report artifact_path, but neither can author a requested deliverable.
  return tools.some(tool => tool.createsArtifactsFromContent || tool.capabilities?.some(capability =>
    capability.category === "artifact_production" || tool.source && capability.producesEvidenceKinds?.includes("artifact_path")
      && capability.category !== "artifact_verification"));
}

function requiresFileProduction(
  step: PlanProposal["steps"][number],
  taskIntent: {
    readonly deliverySurface?: "conversation" | "workspace_artifact";
    readonly artifactKind?: string;
  } | undefined,
): boolean {
  // A file producer is an authorization requirement, so it must be derived
  // from the structured delivery contract rather than natural-language text.
  if (taskIntent?.deliverySurface === "conversation" && taskIntent.artifactKind === "none") return false;
  if (taskIntent?.deliverySurface === "workspace_artifact" && taskIntent.artifactKind !== "none") return true;
  return step.requiredCapabilities.includes("workspace_artifact_write")
    || step.evidenceContract?.requiredKinds.some((kind) => ARTIFACT_DELIVERY_EVIDENCE_KINDS.has(kind)) === true
    || step.successCriteria.some((criterion) => ARTIFACT_DELIVERY_EVIDENCE_KINDS.has(criterion.id));
}

/**
 * TaskIntent is a Run-level projection.  A multi-target Run can contain both
 * workspace and conversation delivery, so Admission must project that intent
 * through the leaf's exact target ownership before it derives capabilities or
 * evidence gates. Targetless prerequisites own no terminal delivery surface;
 * they can still require intermediate file capabilities/evidence explicitly.
 */
function deliveryIntentForStep(
  targetIds: readonly string[],
  canonicalTargets: readonly CanonicalDeliveryTarget[],
  fallback: {
    readonly deliverySurface?: "conversation" | "workspace_artifact";
    readonly artifactKind?: string;
    readonly sourceNeed?: "none" | "lookup_lite" | "source_grounded" | "strict_user_source";
  } | undefined,
): {
  readonly deliverySurface?: "conversation" | "workspace_artifact";
  readonly artifactKind?: string;
  readonly sourceNeed?: "none" | "lookup_lite" | "source_grounded" | "strict_user_source";
} | undefined {
  if (targetIds.length === 0) return fallback?.sourceNeed === undefined
    ? undefined
    : { sourceNeed: fallback.sourceNeed };
  const targets = new Map(canonicalTargets.map((target) => [target.targetId, target]));
  const owned = targetIds
    .map((targetId) => targets.get(targetId))
    .filter((target): target is CanonicalDeliveryTarget => target !== undefined);
  const artifactTarget = owned.find((target) => target.surface === "workspace_artifact" && target.kind !== "none");
  if (artifactTarget !== undefined) {
    return {
      deliverySurface: "workspace_artifact",
      artifactKind: artifactTarget.kind,
      ...(fallback?.sourceNeed === undefined ? {} : { sourceNeed: fallback.sourceNeed }),
    };
  }
  return {
    deliverySurface: "conversation",
    artifactKind: "none",
    ...(fallback?.sourceNeed === undefined ? {} : { sourceNeed: fallback.sourceNeed }),
  };
}

function normalizeArtifactTargetsForStep(input: {
  readonly step: PlanProposal["steps"][number];
  readonly taskSemantics?: StructuredTaskUnderstanding;
}): readonly ArtifactTarget[] {
  const requested = input.taskSemantics?.artifactTargets ?? [];
  const ownedDeliveryTargetIds = new Set(input.step.targetIds ?? []);
  return requested.filter((target) => ownedDeliveryTargetIds.has(target.deliveryTargetId)).map((target) => {
    return {
      id: target.id,
      deliveryTargetId: target.deliveryTargetId,
      purpose: target.purpose,
      ...(target.kind === undefined ? {} : { kind: target.kind }),
      ...(target.format === undefined ? {} : { format: target.format }),
      terminalRequired: true,
    };
  });
}

function normalizeTargetIdsForStep(
  step: PlanProposal["steps"][number],
  canonicalTargets: readonly CanonicalDeliveryTarget[],
): readonly string[] {
  const requestedIds = new Set(canonicalTargets.map((target) => target.targetId));
  const targetIds = [...new Set(step.targetIds ?? [])];
  const unknown = targetIds.filter((targetId) => !requestedIds.has(targetId));
  if (unknown.length > 0) reject(`Step ${step.id} binds unknown delivery target(s): ${unknown.join(", ")}`);
  return targetIds;
}

function deliveryTargetSuccessCriteria(
  targetIds: readonly string[],
  canonicalTargets: readonly CanonicalDeliveryTarget[],
): readonly SuccessCriterion[] {
  const byId = new Map(canonicalTargets.map((target) => [target.targetId, target]));
  return targetIds.map((targetId) => {
    const target = byId.get(targetId);
    if (target === undefined) reject(`Unknown delivery target ${targetId}`);
    return {
      id: `delivery_target:${targetId}`,
      targetId,
      description: `Deliver ${targetId} ${target.surface === "conversation" ? "in the conversation" : target.ifMatches ? "as a file for matches or an inline finding for a verified complete no-match" : `as ${target.expectedCount} workspace file target(s)`}: ${target.purpose}. Check content, source and coverage. Analysis requires supported conclusions beyond the underlying records.`,
      source: "task" as const,
      verification: "model_judged" as const,
      blocking: true,
    };
  });
}

function assertDeliveryTargetCoverage(
  steps: readonly PlanStep[],
  canonicalTargets: readonly CanonicalDeliveryTarget[],
  acceptedTargetIds: ReadonlySet<string>,
  retainedStepIds: ReadonlySet<string>,
  allowMissing = false,
): void {
  if (canonicalTargets.length === 0) return;
  const owners = new Map<string, string[]>();
  for (const step of steps) {
    for (const targetId of step.executionBinding.targetIds) {
      if (acceptedTargetIds.has(targetId) && !retainedStepIds.has(step.id)) {
        reject(`Accepted delivery target ${targetId} already has an assessed realization; a new Step cannot reassign or reproduce it. Preserve its canonical acceptance and current binding.`);
      }
      owners.set(targetId, [...(owners.get(targetId) ?? []), step.id]);
    }
  }
  // Coverage is a sum of durable accepted deliveries and scheduled producers,
  // not a demand to produce every target again in each Plan revision.
  const missing = canonicalTargets.filter((target) => !acceptedTargetIds.has(target.targetId) && (owners.get(target.targetId)?.length ?? 0) === 0);
  const duplicate = [...owners].filter(([, stepIds]) => stepIds.length > 1);
  if ((!allowMissing && missing.length > 0) || duplicate.length > 0) {
    const details = [
      ...(allowMissing || missing.length === 0 ? [] : [`missing ${missing.map((target) => target.targetId).join(", ")}`]),
      ...(duplicate.length === 0 ? [] : [`multiply owned ${duplicate.map(([targetId]) => targetId).join(", ")}`]),
    ];
    throw new AppError("PLAN_NOT_ADMITTED", `Plan targetIds must cover canonical delivery targets exactly once: ${details.join("; ")}`, 422, {
      completenessIssues: missing.map(target => ({ code: "TARGET_NOT_SCHEDULED", targetId: target.targetId, deferrableWith: "progressive-v1" })),
      blockingIssues: duplicate.map(([targetId, stepIds]) => ({ code: "TARGET_OWNERSHIP_CONFLICT", targetId, stepIds, deferrable: false })),
    });
  }
}

function assertArtifactTargetCoverage(
  steps: readonly PlanStep[],
  taskSemantics?: StructuredTaskUnderstanding,
  targetScopeIds?: readonly string[],
  acceptedTargetIds: ReadonlySet<string> = new Set(),
): void {
  const requested = taskSemantics?.artifactTargets ?? [];
  const scopedRequested = targetScopeIds === undefined ? requested : requested.filter((target) => targetScopeIds.includes(target.id));
  if (scopedRequested.length === 0) return;
  const targets = steps.flatMap((step) => step.executionBinding.artifactTargets ?? []);
  const ids = new Set<string>();
  for (const target of targets) {
    if (ids.has(target.id)) reject(`Artifact target ${target.id} is declared by more than one step`);
    ids.add(target.id);
  }
  const terminal = targets.filter((target) => target.terminalRequired);
  const requestedHasExplicitIdentity = taskSemantics?.deliverables?.filter((item) =>
    item.surface === "workspace_artifact" && item.kind !== "none"
  ).every((item) => item.targetId !== undefined && item.purpose !== undefined) === true;
  if (requestedHasExplicitIdentity) {
    const terminalIds = new Set([...terminal.map((target) => target.id), ...scopedRequested
      .filter((target) => acceptedTargetIds.has(target.deliveryTargetId ?? target.id)).map((target) => target.id)]);
    const missing = scopedRequested.filter((target) => !terminalIds.has(target.id));
    const unexpected = terminal.filter((target) => !scopedRequested.some((requestedTarget) => requestedTarget.id === target.id));
    if (missing.length > 0 || unexpected.length > 0) {
      const details = [
        ...(missing.length === 0 ? [] : [`missing ${missing.map((target) => target.id).join(", ")}`]),
        ...(unexpected.length === 0 ? [] : [`unexpected ${unexpected.map((target) => target.id).join(", ")}`]),
      ];
      reject(`Plan targetIds must cover the requested targets exactly: ${details.join("; ")}`);
    }
    return;
  }
  const targetCounts = countArtifactTargetShapes(terminal);
  const requestedCounts = countArtifactTargetShapes(scopedRequested.filter((target) => !acceptedTargetIds.has(target.deliveryTargetId ?? target.id)));
  for (const [shape, count] of requestedCounts) {
    if ((targetCounts.get(shape) ?? 0) < count) {
      reject(`Plan has no terminal artifactTargets covering requested ${shape} deliverable(s)`);
    }
  }
}

function countArtifactTargetShapes(values: readonly Pick<ArtifactTarget, "kind" | "format">[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) {
    const shape = `${value.kind?.trim().toLowerCase() ?? "*"}:${value.format?.trim().toLowerCase().replace(/^\./u, "") ?? "*"}`;
    counts.set(shape, (counts.get(shape) ?? 0) + 1);
  }
  return counts;
}

function reject(message: string, details?: Readonly<Record<string, unknown>>): never {
  throw new AppError("PLAN_NOT_ADMITTED", message, 422, details);
}
