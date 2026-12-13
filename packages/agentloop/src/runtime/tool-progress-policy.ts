import { canonicalArtifactFormatFamily, isSourceArtifactPath, semanticArtifactFamily } from "../shared/artifact-format.ts";
import type { ArtifactTarget, StepEvidenceProducerBinding } from "../planning/contracts.ts";
import type { AgentLoopToolEvidence, ModelToolCall } from "./contracts.ts";
import type { UploadedSourceSummary } from "./contracts.ts";
import { matchesCurrentUploadedSource } from "./source-evidence.ts";
import {
  parseJsonRecord,
  canonicalArtifactAcceptanceVerdict,
  runtimeEvidenceKindArrays,
  runtimeEvidenceRecordsFromToolResult,
} from "./tool-result-evidence.ts";

export interface RuntimeToolProgressPolicy {
  readonly schema: "agentloop.runtimeToolProgressPolicy/v1";
  readonly requiredEvidenceKinds: readonly string[];
  /** Canonical delivery targets owned by this Step. */
  readonly targetIds: readonly string[];
  /** Admitted capability/Tool ownership for each Step evidence obligation. */
  readonly evidenceProducers?: readonly StepEvidenceProducerBinding[];
  /** Current authorized uploads; matched by identity/version, not Tool family. */
  readonly uploadedSources?: readonly UploadedSourceSummary[];
  readonly requiredUploadedSourceIds?: readonly string[];
  /** Semantic delivery family such as document, presentation, or audio. */
  readonly expectedArtifactKind?: string;
  /** Exact output format resolved from the admitted task, such as pdf or html. */
  readonly expectedArtifactFormat?: string;
  /** Step-local artifact obligations. These supersede the legacy single target projection. */
  readonly artifactTargets?: readonly ArtifactTarget[];
  /** A requested file must be authored after any declared Skill workflow fact it consumes. */
  readonly artifactDeliveryRequired?: boolean;
  /** Explicitly step/decision-bound actions whose outputs are prerequisite evidence for this leaf. */
  readonly workflowEvidenceActions: readonly RuntimeWorkflowEvidenceAction[];
  readonly autoCompleteFromEvidence?: boolean;
  readonly maxExploratoryPrimarySteps: number;
  readonly maxExploratoryGraceSteps: number;
  readonly exploratoryToolNames: readonly string[];
  readonly setupToolNames: readonly string[];
  readonly evidenceProducingToolNames: readonly string[];
  readonly repairDirective: string;
  readonly diagnosticRepairDirective: string;
}

export interface RuntimeWorkflowEvidenceAction {
  readonly skillName: string;
  readonly executorId: string;
  readonly actionId: string;
  readonly command: string;
  readonly script: string;
  readonly args: readonly string[];
  readonly producesEvidenceKinds: readonly string[];
}

export interface RuntimeToolProgressState {
  readonly exploratoryOnlyPrimarySteps: number;
  readonly exploratoryOnlyPrimaryRejections: number;
  readonly exploratoryOnlyGraceSteps: number;
  readonly exploratoryOnlyRejections: number;
  readonly diagnosticExploratoryRejections: number;
  readonly nonDeliverableSourceMutationRejections: number;
}

export interface RuntimeToolProgressDecision {
  readonly state: RuntimeToolProgressState;
  /** Advice to include with the next execution feedback, not a tool veto. */
  readonly progressHint?: string;
}

/**
 * A candidate-rejection hint belongs to the progress policy because it is
 * advice about the value of another turn, never a substitute for Assessment
 * or a Tool authorization decision.
 */
export function candidateRejectionProgressHint(input: {
  readonly policy?: RuntimeToolProgressPolicy;
  readonly evidence: readonly AgentLoopToolEvidence[];
  readonly rejectedCandidateCount: number;
}): string {
  const webSearchCount = input.evidence.filter((item) => item.toolName === "websearch").length;
  const webFetchCount = input.evidence.filter((item) => item.toolName === "webfetch").length;
  const successfulSourceCount = input.evidence.filter((item) =>
    !item.isError && (item.toolName === "websearch" || item.toolName === "webfetch")
  ).length;
  const hasSourceEvidence = webSearchCount > 0 || webFetchCount > 0;
  return [
    "<runtime_progress_hint>",
    `The Runtime has rejected ${input.rejectedCandidateCount} completion candidate(s). Do not repeat the rejected format, internal markup, or an unexecuted Tool call.`,
    "Decide only from expected marginal evidence benefit: another retrieval is useful only when it can materially improve an uncovered claim's coverage, independent corroboration, freshness, or citation traceability.",
    ...(hasSourceEvidence
      ? [`Current source activity: ${webSearchCount} search call(s), ${webFetchCount} fetch call(s), ${successfulSourceCount} successful source action(s).`]
      : []),
    ...(input.policy === undefined || input.policy.requiredEvidenceKinds.length === 0
      ? []
      : [`Current observable evidence obligations: ${input.policy.requiredEvidenceKinds.join(", ")}.`]),
    "Use the current canonical gaps to distinguish missing observations from a delivery revision. A caveat records an unresolved requirement; it does not fulfill it. If no authorized action can address the gap, report that limitation so Runtime can choose recovery or stopping.",
    "When execution tools are available, emit a needed action structurally rather than describing a future retrieval. A tool-free convergence turn can only submit a candidate from existing evidence.",
    "</runtime_progress_hint>",
  ].join("\n");
}

export type RuntimeStepNextAction =
  | "acquire_source_evidence"
  | "materialize_runtime_result_evidence"
  | "produce_artifact"
  | "verify_existing_artifact"
  | "repair_artifact_source"
  | "repair_computation_binding"
  | "execute_repaired_computation"
  | "repair_command_contract"
  | "submit_completion_candidate"
  | "produce_required_evidence";

export type RuntimeStepWorkProductStatus =
  | "none"
  | "process_artifact_available"
  | "deliverable_available"
  | "accepted";

export interface RuntimeStepArtifactRef {
  readonly path: string;
  readonly sourceTool: string;
  readonly toolCallId: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly artifactKind?: string;
  readonly acceptanceProfile?: string;
}

export interface RuntimeStepWorkProductState {
  readonly schema: "agentloop.runtimeStepWorkProductState/v1";
  readonly status: RuntimeStepWorkProductStatus;
  readonly acceptanceRequired: boolean;
  readonly expectedArtifactKind?: string;
  readonly expectedArtifactFormat?: string;
  readonly artifactTargets?: readonly ArtifactTarget[];
  readonly deliverableArtifacts: readonly RuntimeStepArtifactRef[];
  readonly processArtifacts: readonly RuntimeStepArtifactRef[];
}

export interface RuntimeStepEvidenceState {
  readonly sourceEvidence?: readonly {
    readonly sourceId: string;
    readonly status: "observed" | "missing" | "version_mismatch";
    readonly evidenceToolCallIds: readonly string[];
    readonly reason: string;
  }[];
  readonly schema: "agentloop.runtimeStepEvidenceState/v1";
  readonly requiredEvidenceKinds: readonly string[];
  readonly satisfiedEvidenceKinds: readonly string[];
  readonly caveatedEvidenceKinds: readonly string[];
  readonly failedEvidenceKinds: readonly string[];
  readonly missingRequiredEvidenceKinds: readonly string[];
  /** Required evidence that only a user-visible completion candidate can provide. */
  readonly pendingCandidateEvidenceKinds: readonly string[];
  /** Remaining evidence that requires a Tool result before a candidate can be assessed. */
  readonly missingToolEvidenceKinds: readonly string[];
  readonly workProduct: RuntimeStepWorkProductState;
  readonly knownArtifacts: readonly RuntimeStepArtifactRef[];
  readonly processArtifacts: readonly RuntimeStepArtifactRef[];
  readonly recentActionableDiagnostic: boolean;
  readonly recentComputationBindingMismatch: boolean;
  readonly recentPatchPreconditionFailure: boolean;
  /** Request-local explanations, never a second persisted completion state. */
  readonly evidenceDecision?: {
    readonly diagnostics: readonly RuntimeComputationDiagnostic[];
    readonly assessmentBlockers: readonly { readonly kind: string; readonly targetIds: readonly string[];
      readonly sourceToolCallIds: readonly string[]; readonly sources: readonly RuntimeStepArtifactRef[];
      readonly producers: readonly StepEvidenceProducerBinding[]; readonly missing: string; readonly reason: string;
      readonly expectedAction: RuntimeStepNextAction }[];
  };
  /** Only an explicitly requested computation can create an execution obligation. */
  readonly pendingComputation?: { readonly toolCallId: string; readonly sourceMutationCount: number };
  readonly nextAction: RuntimeStepNextAction;
  readonly requiredWorkflowAction?: RuntimeWorkflowEvidenceAction;
  readonly evidenceProducingToolNames: readonly string[];
  readonly exploratoryToolNames: readonly string[];
  readonly instruction: string;
}

export interface RuntimeComputationDiagnostic {
  readonly toolCallId: string;
  readonly resultRef?: AgentLoopToolEvidence["resultRef"];
  readonly kind: string;
  readonly error?: string;
  readonly authentication: "unverified";
  /** Output ownership is not proof that a calculation is necessary for it. */
  readonly outputs: readonly unknown[];
  readonly observation?: Readonly<Record<string, unknown>>;
  readonly applicability: "unknown";
}

/**
 * Post-commit result reduction. Producer authorization is decided while the
 * result remains adjacent to its invocation; Assessment later consumes only
 * these admitted facts and never repeats that process check.
 */
export function admittedEvidenceKindsForCommittedResult(input: {
  readonly evidence: AgentLoopToolEvidence;
  readonly policy?: RuntimeToolProgressPolicy;
}): readonly string[] {
  if (input.evidence.isError || input.policy === undefined) return [];
  return [...collectPolicyEvidenceKinds(
    [input.evidence],
    policyScopedToCommittedArtifact(input.evidence, input.policy),
  ).satisfied].sort();
}

/**
 * A committed receipt is an attestation about one concrete artifact, whereas
 * an artifact-target set is a leaf-wide completion obligation.  Reducing a
 * single receipt against every target would erase its otherwise authenticated
 * facts whenever a composite leaf has two outputs.  Scope this reduction to
 * one compatible target; the later aggregate gate still requires distinct
 * paths to cover every target, so one receipt cannot complete two targets.
 */
function policyScopedToCommittedArtifact(
  evidence: AgentLoopToolEvidence,
  policy: RuntimeToolProgressPolicy,
): RuntimeToolProgressPolicy {
  const artifact = artifactRefFromEvidence(evidence);
  const targets = policy.artifactTargets;
  if (artifact === undefined || targets === undefined || targets.length < 2) return policy;
  const target = targets.find((candidate) => artifactMatchesTarget(artifact, candidate, policy));
  return target === undefined ? policy : { ...policy, artifactTargets: [target] };
}

export interface RuntimeEvidenceCompletionCandidate {
  readonly schema: "agentloop.runtimeEvidenceCompletionCandidate/v1";
  readonly output: string;
  readonly requiredEvidenceKinds: readonly string[];
  readonly satisfiedEvidenceKinds: readonly string[];
  readonly caveatedEvidenceKinds: readonly string[];
  readonly sourceToolCallIds: readonly string[];
  readonly artifacts: readonly RuntimeStepArtifactRef[];
}

export function initialRuntimeToolProgressState(): RuntimeToolProgressState {
  return {
    exploratoryOnlyPrimarySteps: 0,
    exploratoryOnlyPrimaryRejections: 0,
    exploratoryOnlyGraceSteps: 0,
    exploratoryOnlyRejections: 0,
    diagnosticExploratoryRejections: 0,
    nonDeliverableSourceMutationRejections: 0,
  };
}

export function deriveEvidenceCompletionCandidate(input: {
  readonly policy?: RuntimeToolProgressPolicy;
  readonly evidence: readonly AgentLoopToolEvidence[];
  readonly latestEvidence: readonly AgentLoopToolEvidence[];
  readonly userInput?: string;
}): RuntimeEvidenceCompletionCandidate | undefined {
  const policy = input.policy;
  if (policy === undefined || policy.requiredEvidenceKinds.length === 0) return undefined;
  if (policy.autoCompleteFromEvidence !== true) return undefined;
  if (input.latestEvidence.length === 0 || input.latestEvidence.some((item) => item.isError)) return undefined;
  const evidenceKinds = collectPolicyEvidenceKinds(input.evidence, policy);
  const workProduct = classifyWorkProduct(input.evidence, policy, evidenceKinds);
  const successfulToolCallIds = input.evidence
    .filter((item) => !item.isError)
    .map((item) => item.toolCallId);
  const missingRequiredEvidenceKinds = policy.requiredEvidenceKinds.filter((kind) =>
    !evidenceKindSatisfiedByCompletionGate(kind, evidenceKinds)
  );
  if (missingRequiredEvidenceKinds.length > 0) return undefined;
  const artifacts = workProduct.deliverableArtifacts;
  const satisfiedEvidenceKinds = [...evidenceKinds.satisfied].sort();
  const caveatedEvidenceKinds = [...evidenceKinds.caveated].sort();
  const sourceToolCallIds = uniqueStrings(successfulToolCallIds);
  return {
    schema: "agentloop.runtimeEvidenceCompletionCandidate/v1",
    output: formatEvidenceCompletionDelivery({
      artifacts,
      caveatedEvidenceKinds,
      language: preferredDeliveryLanguage(input.userInput),
    }),
    requiredEvidenceKinds: policy.requiredEvidenceKinds,
    satisfiedEvidenceKinds,
    caveatedEvidenceKinds,
    sourceToolCallIds,
    artifacts,
  };
}

export function deriveRuntimeStepEvidenceState(input: {
  readonly policy?: RuntimeToolProgressPolicy;
  readonly evidence: readonly AgentLoopToolEvidence[];
}): RuntimeStepEvidenceState | undefined {
  const policy = input.policy;
  if (policy === undefined) return undefined;
  const evidenceKinds = collectPolicyEvidenceKinds(input.evidence, policy);
  const missingRequiredEvidenceKinds = policy.requiredEvidenceKinds
    .filter((kind) => !evidenceKinds.satisfied.has(kind));
  const pendingCandidateEvidenceKinds = missingRequiredEvidenceKinds
    .filter((kind) => CANDIDATE_CONTAINED_EVIDENCE_KINDS.has(kind));
  const missingToolEvidenceKinds = missingRequiredEvidenceKinds
    .filter((kind) => !CANDIDATE_CONTAINED_EVIDENCE_KINDS.has(kind));
  const workProduct = classifyWorkProduct(input.evidence, policy, evidenceKinds);
  const pendingComputation = pendingComputationExecution(input.evidence);
  const physicalCheckMissing = policy.artifactDeliveryRequired === true
    && workProduct.status === "deliverable_available" && hasAnyTool(policy, ["verify_artifact_acceptance"])
    && !workProduct.deliverableArtifacts.every(artifact => input.evidence.some(item => !item.isError && item.toolName === "register_artifacts"
      && runtimeEvidenceRecordsFromToolResult(item.result).some(record => record.schema === "agentloop.artifactRegistration/v1"
        && Array.isArray(record.artifacts) && record.artifacts.some(value => asRecord(value)?.path === artifact.path && asRecord(value)?.sha256 === artifact.sha256))));
  const currentMissing = physicalCheckMissing ? uniqueStrings([...missingRequiredEvidenceKinds, "artifact_acceptance"]) : missingRequiredEvidenceKinds;
  const recentActionableDiagnostic = (currentMissing.some(kind => !CANDIDATE_CONTAINED_EVIDENCE_KINDS.has(kind)) || pendingComputation !== undefined)
    && hasRecentActionableDiagnostic(input.evidence);
  const recentComputationBindingMismatch = pendingComputation !== undefined && hasRecentComputationBindingMismatch(input.evidence);
  const diagnostics = computationDiagnostics(input.evidence);
  const recentPatchPreconditionFailure = recentActionableDiagnostic && hasRecentPatchPreconditionFailure(input.evidence);
  const nextAction = nextActionForEvidenceGap({
    missingRequiredEvidenceKinds: currentMissing,
    satisfiedEvidenceKinds: [...evidenceKinds.satisfied],
    failedEvidenceKinds: [...evidenceKinds.failed],
    recentActionableDiagnostic,
    recentComputationBindingMismatch,
    pendingComputation,
    workProduct,
    policy,
  });
  const evidenceProducingToolNames = evidenceProducingToolsForAction(nextAction, policy);
  const requiredWorkflowAction = pendingWorkflowEvidenceAction(policy, new Set(missingRequiredEvidenceKinds));
  const assessmentBlockers = uniqueStrings([...missingToolEvidenceKinds, ...(physicalCheckMissing ? ["artifact_acceptance"] : []),
    ...(pendingComputation === undefined ? [] : ["pending_computation"])])
    .map(kind => ({ kind, targetIds: policy.targetIds,
      sourceToolCallIds: kind === "pending_computation" ? [pendingComputation!.toolCallId]
        : workProduct.deliverableArtifacts.map(artifact => artifact.toolCallId),
      sources: workProduct.deliverableArtifacts,
      producers: policy.evidenceProducers?.filter(producer => producer.evidenceKind === kind) ?? [],
      missing: kind, reason: kind === "pending_computation" ? "The declared computation has no authenticated successful result."
        : "The current admitted step evidence obligation is not satisfied by current receipts.", expectedAction: nextAction }));
  return {
    schema: "agentloop.runtimeStepEvidenceState/v1",
    ...(!policy.requiredUploadedSourceIds?.length ? {} : { sourceEvidence: policy.requiredUploadedSourceIds.map(sourceId => {
      const matching = input.evidence.filter(item => !item.isError
        && ["read_source", "materialize_source_file", "extract_source_tables"].includes(item.toolName)
        && parseJsonRecord(item.result)?.sourceId === sourceId);
      const current = matching.filter(item => matchesCurrentUploadedSource(item.toolName, item.result, policy.uploadedSources ?? []));
      return { sourceId, status: current.length > 0 ? "observed" as const : matching.length > 0 ? "version_mismatch" as const : "missing" as const,
        evidenceToolCallIds: current.map(item => item.toolCallId),
        reason: current.length > 0 ? "Current upload windows were acquired; semantic sufficiency is assessed separately."
          : matching.length > 0 ? "The recorded read does not match the current upload identity or integrity."
          : "No current upload observation is recorded; use an authorized source observation or bound Result." };
    }) }),
    requiredEvidenceKinds: policy.requiredEvidenceKinds,
    satisfiedEvidenceKinds: [...evidenceKinds.satisfied].sort(),
    caveatedEvidenceKinds: [...evidenceKinds.caveated].sort(),
    failedEvidenceKinds: [...evidenceKinds.failed].sort(),
    missingRequiredEvidenceKinds,
    pendingCandidateEvidenceKinds,
    missingToolEvidenceKinds,
    workProduct,
    knownArtifacts: workProduct.deliverableArtifacts,
    processArtifacts: workProduct.processArtifacts,
    recentActionableDiagnostic,
    recentComputationBindingMismatch,
    recentPatchPreconditionFailure,
    // Existing receipt gaps already have their canonical projection. Add the
    // explanation only when distinguishing diagnostics or implicit readiness.
    ...(diagnostics.length === 0 && pendingComputation === undefined && !physicalCheckMissing
      ? {} : { evidenceDecision: { diagnostics, assessmentBlockers } }),
    ...(pendingComputation === undefined ? {} : { pendingComputation }),
    nextAction,
    ...(requiredWorkflowAction === undefined ? {} : { requiredWorkflowAction }),
    evidenceProducingToolNames,
    exploratoryToolNames: recentPatchPreconditionFailure
      ? policy.exploratoryToolNames.filter((name) => PATCH_REBASE_READ_TOOL_NAMES.has(name))
      : recentActionableDiagnostic || nextAction === "verify_existing_artifact" || nextAction === "repair_computation_binding"
        || nextAction === "execute_repaired_computation" || nextAction === "repair_command_contract" ? [] : policy.exploratoryToolNames,
    instruction: instructionForStepState({
      workProduct,
      nextAction,
      recentActionableDiagnostic,
      recentComputationBindingMismatch,
      diagnostics,
      pendingComputation,
      recentPatchPreconditionFailure,
      evidenceProducingToolNames,
      ...(requiredWorkflowAction === undefined ? {} : { requiredWorkflowAction }),
    }),
  };
}

export function runtimeStepToolProgressPolicy(
  requiredEvidenceKinds: readonly string[],
  options: {
    readonly expectedArtifactKind?: string;
    readonly targetIds?: readonly string[];
    readonly expectedArtifactFormat?: string;
    readonly artifactTargets?: readonly ArtifactTarget[];
    readonly artifactDeliveryRequired?: boolean;
    readonly workflowEvidenceActions?: readonly RuntimeWorkflowEvidenceAction[];
    readonly evidenceProducers?: readonly StepEvidenceProducerBinding[];
    readonly uploadedSources?: readonly UploadedSourceSummary[];
    readonly requiredUploadedSourceIds?: readonly string[];
    readonly scope?: "artifact" | "source" | "generic";
    readonly additionalExploratoryToolNames?: readonly string[];
    readonly additionalEvidenceProducingToolNames?: readonly string[];
  } = {},
): RuntimeToolProgressPolicy {
  const scope = options.scope ?? "generic";
  const observableRequiredEvidenceKinds = requiredEvidenceKinds.filter((kind) =>
    OBSERVABLE_COMPLETION_EVIDENCE_KINDS.has(kind)
    // A semantic Plan requirement without an admitted receipt producer is
    // still assessed against the original Results. It cannot be a Runtime
    // receipt prerequisite: repeating an action cannot create a protocol
    // that no authorized producer declares. Physical artifact facts and the
    // candidate's delivery remain observable at their existing boundaries.
    && (options.evidenceProducers === undefined
      || ARTIFACT_WORK_PRODUCT_EVIDENCE_KINDS.has(kind)
      || CANDIDATE_CONTAINED_EVIDENCE_KINDS.has(kind)
      || options.evidenceProducers.some(producer => producer.evidenceKind === kind && producer.resolvedToolNames.length > 0)
      || options.workflowEvidenceActions?.some(action => action.producesEvidenceKinds.includes(kind)))
  );
  return {
    schema: "agentloop.runtimeToolProgressPolicy/v1",
    // Track only evidence kinds that a canonical Runtime receipt can observe.
    // This includes source acquisition effects such as source_summary, but it
    // never treats the receipt as proof that the model interpreted the source
    // correctly.
    requiredEvidenceKinds: observableRequiredEvidenceKinds,
    targetIds: Object.freeze([...(options.targetIds ?? [])]),
    ...(options.uploadedSources === undefined ? {} : { uploadedSources: options.uploadedSources }),
    ...(options.requiredUploadedSourceIds === undefined ? {} : { requiredUploadedSourceIds: options.requiredUploadedSourceIds }),
    ...(options.evidenceProducers === undefined
      ? {}
      : { evidenceProducers: Object.freeze([...options.evidenceProducers]) }),
    ...(options.expectedArtifactKind === undefined ? {} : { expectedArtifactKind: options.expectedArtifactKind }),
    ...(options.expectedArtifactFormat === undefined ? {} : { expectedArtifactFormat: options.expectedArtifactFormat }),
    ...(options.artifactTargets === undefined || options.artifactTargets.length === 0 ? {} : { artifactTargets: options.artifactTargets }),
    ...(options.artifactDeliveryRequired === true ? { artifactDeliveryRequired: true } : {}),
    workflowEvidenceActions: Object.freeze([...(options.workflowEvidenceActions ?? [])]),
    // Receipts authenticate observable effects, but they do not establish
    // that an artifact's semantic content is the user's finished work. An
    // artifact-producing Step must therefore return to the model for an
    // explicit final candidate after Runtime acceptance; this also preserves
    // multi-write workflows without inferring continuation from prose or a
    // tool-specific convention. Source-only and generic evidence workflows
    // may still complete directly from their authenticated receipts.
    autoCompleteFromEvidence: scope !== "artifact"
      && observableRequiredEvidenceKinds.some((kind) => AUTO_COMPLETABLE_EVIDENCE_KINDS.has(kind)),
    maxExploratoryPrimarySteps: scope === "source" ? 8 : 3,
    maxExploratoryGraceSteps: scope === "source" ? 3 : 2,
    exploratoryToolNames: uniqueStrings([
      "computer_find_files",
      "computer_list_directory",
      "computer_read_file",
      "computer_read_files",
      "computer_read_json",
      "computer_search_text",
      "extract_source_tables",
      "read_source",
      "visible_find_files",
      "visible_index_directory",
      "visible_read_file",
      "visible_read_files",
      "visible_extract_tables",
      "visible_list_directory",
      "webfetch",
      "websearch",
      ...(options.additionalExploratoryToolNames ?? []),
    ]),
    setupToolNames: ["load_skill"],
    evidenceProducingToolNames: uniqueStrings([
      "materialize_result_json",
      "computer_patch_file",
      "computer_write_file",
      "computer_run_command",
      "computer_inspect_table",
      "computer_compute_table",
      "convert_artifact",
      "extract_source_tables",
      "visible_extract_tables",
      "verify_artifact_acceptance",
      ...(options.additionalEvidenceProducingToolNames ?? []),
    ]),
    repairDirective: [
      "<runtime_tool_progress_repair>",
      scope === "source"
        ? "Read-only exploration has exceeded the bounded exploration budget for this source-evidence step."
        : "Read-only exploration has exceeded the bounded exploration budget for this artifact-producing step.",
      `Required observable evidence kinds: ${observableRequiredEvidenceKinds.length === 0 ? "unspecified" : observableRequiredEvidenceKinds.join(", ")}.`,
      scope === "source"
        ? "Use one focused evidence-producing action next: emit a durable structured extraction artifact, run a source parser, summarize an extracted table artifact, or return a completion candidate with explicit caveats when the remaining evidence cannot be produced locally."
        : "Use an evidence-producing tool next: write or update the artifact source, run the Skill validator/build/render command, or verify artifact acceptance.",
      "Do not keep listing, searching, or reading references unless a validator, build, render, or acceptance diagnostic names a concrete missing field or contract.",
      "Treat this as a benefit decision, not a mandatory next Tool call: act only when the next action can materially improve an unmet current-step success criterion; otherwise submit the bounded summary or completion candidate now.",
      scope === "source"
        ? "If the source evidence cannot be completed with the current grants, return a truthful incomplete completion candidate instead of spending more read-only tool turns."
        : "If the artifact cannot be produced with the current evidence, return a truthful incomplete completion candidate instead of spending more read-only tool turns.",
      "</runtime_tool_progress_repair>",
    ].join("\n"),
    diagnosticRepairDirective: [
      "<runtime_validation_diagnostic_repair>",
      scope === "source"
        ? "A recent parser, extraction, validator, or source tool result already named a concrete source-evidence diagnostic."
        : "A recent validator, build, render, parser, or acceptance tool result already named a concrete artifact diagnostic.",
      `Required observable evidence kinds: ${observableRequiredEvidenceKinds.length === 0 ? "unspecified" : observableRequiredEvidenceKinds.join(", ")}.`,
      scope === "source"
        ? "Use an evidence-producing tool next: repair the named extraction/source artifact, rerun the parser, or produce a bounded source evidence receipt."
        : "Use an evidence-producing tool next: patch the named source file, rerun the validator/build/render command, or call verify_artifact_acceptance for the produced artifact.",
      "Do not spend additional turns listing, searching, or rereading references when the diagnostic already includes a concrete path, line/column, rule, missing field, suggested fix, or artifact path.",
      "</runtime_validation_diagnostic_repair>",
    ].join("\n"),
  };
}

const AUTO_COMPLETABLE_EVIDENCE_KINDS = new Set([
  "artifact_path",
  "artifact_non_empty",
  "artifact_acceptance",
  "artifact_openable",
  "format_matches_request",
  "delivery_receipt",
]);

const OBSERVABLE_COMPLETION_EVIDENCE_KINDS = new Set([
  "source_summary",
  "source_urls",
  "schema_summary",
  "record_counts",
  "table_coverage",
  "structured_extraction_artifact",
  "artifact_path",
  "artifact_non_empty",
  "artifact_acceptance",
  "artifact_openable",
  "format_matches_request",
  "delivery_receipt",
]);

// These obligations are established by a user-visible completion candidate and
// verified by Assessment. They are not tool receipts that must be fabricated
// before the model is allowed to answer.
const CANDIDATE_CONTAINED_EVIDENCE_KINDS = new Set([
  "delivery_receipt",
  "explicit_caveats",
]);

// Only these contract kinds (or an expected artifact kind) make a written
// workspace path part of the current leaf's delivery state.
const ARTIFACT_WORK_PRODUCT_EVIDENCE_KINDS = new Set([
  "artifact_path",
  "artifact_non_empty",
  "artifact_acceptance",
  "artifact_openable",
  "format_matches_request",
]);

const NON_DELIVERABLE_ARTIFACT_EVIDENCE_KINDS = new Set([
  "artifact_path",
  "artifact_non_empty",
  "artifact_integrity",
  "artifact_inspection",
  "artifact_openable",
  "format_matches_request",
]);
const ARTIFACT_ACCEPTANCE_EVIDENCE_KINDS = new Set([
  "artifact_acceptance",
  "artifact_openable",
  "format_matches_request",
]);
const ARTIFACT_ACCEPTANCE_RECEIPT_KINDS = new Set([
  "artifact_path",
  "artifact_non_empty",
  ...ARTIFACT_ACCEPTANCE_EVIDENCE_KINDS,
]);

function collectEvidenceKinds(evidence: readonly AgentLoopToolEvidence[]): {
  readonly satisfied: Set<string>;
  readonly caveated: Set<string>;
  readonly failed: Set<string>;
} {
  const satisfied = new Set<string>();
  const caveated = new Set<string>();
  const failed = new Set<string>();
  for (const item of evidence) {
    for (const parsed of runtimeEvidenceRecordsFromToolResult(item.result)) {
      if (!trustedWorkflowEvidenceRecord(item, parsed)) continue;
      collectEvidenceKindsFromRecord(parsed, { satisfied, caveated, failed });
      collectEvidenceKindsFromRecord(asRecord(parsed.artifactReceipt), { satisfied, caveated, failed });
      const workflow = asRecord(parsed.workflowEvidenceReceipt);
      if (workflow === undefined || trustedWorkflowEvidenceRecord(item, workflow)) {
        collectEvidenceKindsFromRecord(asRecord(parsed.evidenceReceipt), { satisfied, caveated, failed });
        collectEvidenceKindsFromRecord(workflow, { satisfied, caveated, failed });
      }
    }
  }
  return { satisfied, caveated, failed };
}

function trustedWorkflowEvidenceRecord(item: AgentLoopToolEvidence, record: Record<string, unknown>): boolean {
  const workflow = record.schema === "agentloop.skillWorkflowEvidenceReceipt/v1"
    || asRecord(record.workflowEvidenceReceipt)?.schema === "agentloop.skillWorkflowEvidenceReceipt/v1";
  return !workflow || item.toolName === "computer_run_command";
}

function collectPolicyEvidenceKinds(
  evidence: readonly AgentLoopToolEvidence[],
  policy: RuntimeToolProgressPolicy,
): {
  readonly satisfied: Set<string>;
  readonly caveated: Set<string>;
  readonly failed: Set<string>;
} {
  const evidenceKinds = collectEvidenceKinds(evidence);
  if (policy.artifactTargets !== undefined && policy.artifactTargets.length > 0) {
    // Raw receipt aggregation says only that *some* artifact exists. For a
    // structured target set it cannot establish the leaf-wide path/non-empty
    // obligations until classifyWorkProduct has checked every target below.
    evidenceKinds.satisfied.delete("artifact_path");
    evidenceKinds.satisfied.delete("artifact_non_empty");
    evidenceKinds.caveated.delete("artifact_path");
    evidenceKinds.caveated.delete("artifact_non_empty");
    evidenceKinds.failed.delete("artifact_path");
    evidenceKinds.failed.delete("artifact_non_empty");
  }
  if (
    policy.expectedArtifactKind !== undefined
    || policy.expectedArtifactFormat !== undefined
    || policy.artifactTargets !== undefined
    || policy.requiredEvidenceKinds.some((kind) => ARTIFACT_ACCEPTANCE_EVIDENCE_KINDS.has(kind))
  ) {
    // Aggregate receipt kinds are only meaningful for the current artifact
    // revision they describe. Do not let an accepted earlier revision (or an
    // accepted artifact of another type) satisfy the acceptance/openability/
    // format obligations after a later write has changed the deliverable.
    const matchingAcceptanceKinds = collectMatchingArtifactAcceptanceKinds(
      evidence,
      policy,
    );
    for (const kind of ARTIFACT_ACCEPTANCE_EVIDENCE_KINDS) {
      evidenceKinds.satisfied.delete(kind);
      evidenceKinds.caveated.delete(kind);
      evidenceKinds.failed.delete(kind);
      if (matchingAcceptanceKinds.satisfied.has(kind)) evidenceKinds.satisfied.add(kind);
      if (matchingAcceptanceKinds.caveated.has(kind)) evidenceKinds.caveated.add(kind);
      if (matchingAcceptanceKinds.failed.has(kind)) evidenceKinds.failed.add(kind);
    }
  }
  const latestArtifactIndex = evidence.reduce((last, item, index) =>
    item.toolName !== "verify_artifact_acceptance" && !item.isError && artifactRefFromEvidence(item) !== undefined
      ? index
      : last,
  -1);
  if (latestArtifactIndex >= 0) {
    for (const kind of ARTIFACT_ACCEPTANCE_EVIDENCE_KINDS) evidenceKinds.failed.delete(kind);
  }
  // Only explicitly bound actions are exclusive producers for their workflow
  // facts. Manifest declarations that merely advertise the same kind never
  // erase neutral receipts from another authorized producer.
  const declaredWorkflowKinds = new Set(policy.workflowEvidenceActions
    .flatMap((action) => action.producesEvidenceKinds)
    .filter((kind) => !ARTIFACT_ACCEPTANCE_RECEIPT_KINDS.has(kind)));
  for (const kind of declaredWorkflowKinds) {
    evidenceKinds.satisfied.delete(kind);
    evidenceKinds.caveated.delete(kind);
    evidenceKinds.failed.delete(kind);
  }
  for (const item of evidence) {
    for (const kind of declaredWorkflowKinds) {
      if (item.isError) continue;
      for (const record of declaredWorkflowEvidenceRecords(item, policy.workflowEvidenceActions)) {
        if (policy.workflowEvidenceActions.some(action => workflowRecordMatchesAction(record, action)
          && action.producesEvidenceKinds.includes(kind))) collectOneEvidenceKindFromRecord(record, kind, evidenceKinds);
      }
    }
  }
  applyAdmittedEvidenceProducerBindings(evidence, policy, evidenceKinds);
  if (policy.requiredUploadedSourceIds?.length && policy.requiredEvidenceKinds.includes("source_summary")
    && policy.evidenceProducers?.some(producer => producer.evidenceKind === "source_summary" && producer.skillId === undefined)) {
    const observed = new Set(evidence.filter(item => !item.isError
      && matchesCurrentUploadedSource(item.toolName, item.result, policy.uploadedSources ?? []))
      .map(item => parseJsonRecord(item.result)?.sourceId));
    if (policy.requiredUploadedSourceIds.some(id => !observed.has(id))) evidenceKinds.satisfied.delete("source_summary");
  }
  const workProduct = classifyWorkProduct(evidence, policy, evidenceKinds);
  if (workProduct.status === "process_artifact_available") {
    for (const kind of NON_DELIVERABLE_ARTIFACT_EVIDENCE_KINDS) {
      evidenceKinds.satisfied.delete(kind);
      evidenceKinds.caveated.delete(kind);
    }
    return evidenceKinds;
  }
  if (workProduct.deliverableArtifacts.length > 0) {
    evidenceKinds.satisfied.add("artifact_path");
    if (workProduct.deliverableArtifacts.some((artifact) => (artifact.bytes ?? 0) > 0)) {
      evidenceKinds.satisfied.add("artifact_non_empty");
    }
  }
  return evidenceKinds;
}

function applyAdmittedEvidenceProducerBindings(
  evidence: readonly AgentLoopToolEvidence[],
  policy: RuntimeToolProgressPolicy,
  evidenceKinds: { readonly satisfied: Set<string>; readonly caveated: Set<string>; readonly failed: Set<string> },
): void {
  if (policy.evidenceProducers === undefined) return;
  for (const kind of policy.requiredEvidenceKinds) {
    if (CANDIDATE_CONTAINED_EVIDENCE_KINDS.has(kind) || ARTIFACT_WORK_PRODUCT_EVIDENCE_KINDS.has(kind)) continue;
    evidenceKinds.satisfied.delete(kind);
    evidenceKinds.caveated.delete(kind);
    evidenceKinds.failed.delete(kind);
    const producers = policy.evidenceProducers.filter((producer) => producer.evidenceKind === kind);
    for (const item of evidence) {
      if (item.isError) continue;
      const neutralUpload = kind === "source_summary" && policy.uploadedSources !== undefined
        && !policy.workflowEvidenceActions.some(action => action.producesEvidenceKinds.includes(kind))
        && producers.some(producer => producer.skillId === undefined)
        && matchesCurrentUploadedSource(item.toolName, item.result, policy.uploadedSources);
      const eligible: readonly StepEvidenceProducerBinding[] = neutralUpload ? [{ evidenceKind: "source_summary", capabilityId: "uploaded_source_read", resolvedToolNames: [item.toolName] }]
        : producers.filter((producer) => producer.resolvedToolNames.includes(item.toolName));
      // With a concrete upload contract, the source reader cannot satisfy it
      // using another upload or an obsolete version, even if its name matches.
      if (kind === "source_summary" && ["read_source", "materialize_source_file", "extract_source_tables"].includes(item.toolName)
        && policy.uploadedSources?.length
        && !matchesCurrentUploadedSource(item.toolName, item.result, policy.uploadedSources)) continue;
      if (eligible.length === 0) continue;
      for (const record of runtimeEvidenceRecordsFromToolResult(item.result)) {
        if (!trustedWorkflowEvidenceRecord(item, record)) continue;
        if (!eligible.some((producer) => producer.skillId === undefined)) {
          const workflow = record.schema === "agentloop.skillWorkflowEvidenceReceipt/v1" ? record : asRecord(record.workflowEvidenceReceipt);
          const skill = asRecord(workflow?.skill);
          if (workflow?.schema === "agentloop.skillWorkflowEvidenceReceipt/v1"
            && eligible.some((producer) => producer.skillId === skill?.skillId)) {
            collectOneEvidenceKindFromRecord(workflow, kind, evidenceKinds);
          }
          continue;
        }
        collectOneEvidenceKindFromRecord(record, kind, evidenceKinds);
        collectOneEvidenceKindFromRecord(asRecord(record.artifactReceipt), kind, evidenceKinds);
        collectOneEvidenceKindFromRecord(asRecord(record.evidenceReceipt), kind, evidenceKinds);
        const workflow = asRecord(record.workflowEvidenceReceipt);
        if (workflow === undefined || trustedWorkflowEvidenceRecord(item, workflow)) {
          collectOneEvidenceKindFromRecord(workflow, kind, evidenceKinds);
        }
      }
      if (eligible.every(producer => producer.skillId !== undefined)) {
        const envelope = parseJsonRecord(item.result);
        const action = asRecord(envelope?.skillAction);
        const execution = asRecord(envelope?.executionReceipt);
        if (item.toolName === "computer_run_command" && item.invokedToolName !== undefined
          && item.invocationStatus === "completed" && item.operationStatus === "succeeded"
          && action?.schema === "agentloop.skillActionInvocation/v1" && action.tool === item.invokedToolName
          && typeof action.packageHash === "string" && action.packageHash.length > 0
          && eligible.some(producer => producer.skillId === action.skillId)
          && execution?.schema === "agentloop.commandExecutionReceipt/v1"
          && execution.startState === "started" && execution.completionState === "exited"
          && envelope?.exitCode === 0 && envelope.timedOut !== true && envelope.truncated !== true
          && envelope.workflowEvidenceReceipt === undefined && envelope.workflowEvidenceFailure === undefined) {
          collectOneEvidenceKindFromRecord(asRecord(envelope.evidenceReceipt), kind, evidenceKinds);
        }
      }
    }
  }
}

function collectOneEvidenceKindFromRecord(
  record: Record<string, unknown> | undefined,
  kind: string,
  output: { readonly satisfied: Set<string>; readonly caveated: Set<string>; readonly failed: Set<string> },
): void {
  const evidenceKinds = runtimeEvidenceKindArrays(record);
  if (evidenceKinds.satisfied.includes(kind)) output.satisfied.add(kind);
  if (evidenceKinds.caveated.includes(kind)) output.caveated.add(kind);
  if (evidenceKinds.failed.includes(kind)) output.failed.add(kind);
}

function collectMatchingArtifactAcceptanceKinds(
  evidence: readonly AgentLoopToolEvidence[],
  policy: RuntimeToolProgressPolicy,
): {
  readonly satisfied: Set<string>;
  readonly caveated: Set<string>;
  readonly failed: Set<string>;
} {
  const targets = artifactTargetsForPolicy(policy);
  const output = { satisfied: new Set<string>(), caveated: new Set<string>(), failed: new Set<string>() };
  if (targets.length === 0) return output;
  const latestArtifactsByPath = new Map(collectKnownArtifacts(evidence).map((artifact) => [artifact.path, artifact]));
  const evidenceIndexByCallId = new Map(evidence.map((item, index) => [item.toolCallId, index]));
  const observationsByPath = new Map<string, {
    readonly artifact: RuntimeStepArtifactRef;
    readonly satisfied: Set<string>;
    readonly caveated: Set<string>;
    readonly failed: Set<string>;
  }>();
  for (const [evidenceIndex, item] of evidence.entries()) {
    if (item.isError || (item.toolName !== "verify_artifact_acceptance" && !item.workspaceArtifactVerified)) continue;
    for (const record of runtimeEvidenceRecordsFromToolResult(item.result)) {
      const receipt = asRecord(record.artifactReceipt);
      const artifactRecord = artifactRecordsFromResult(record)[0]
        ?? artifactRecordsFromResult(receipt ?? {})[0];
      const path = stringField(record, "artifactPath")
        ?? stringField(record, "path")
        ?? stringField(artifactRecord, "path")
        ?? stringField(asRecord(record.output), "path");
      if (path === undefined) continue;
      const artifact: RuntimeStepArtifactRef = {
        path,
        sourceTool: item.toolName,
        toolCallId: item.toolCallId,
        artifactKind: stringField(record, "artifactKind")
          ?? stringField(record, "kind")
          ?? stringField(artifactRecord, "artifactKind")
          ?? stringField(artifactRecord, "kind"),
      };
      if (!targets.some((target) => artifactMatchesTarget(artifact, target, policy))) continue;
      const current = latestArtifactsByPath.get(path);
      if (current === undefined) continue;
      const receiptSha256 = stringField(record, "sha256") ?? stringField(artifactRecord, "sha256");
      if (
        (current.sha256 !== undefined && receiptSha256 !== undefined && current.sha256 !== receiptSha256)
        || (
          (current.sha256 === undefined || receiptSha256 === undefined)
          && evidenceIndex < (evidenceIndexByCallId.get(current.toolCallId) ?? -1)
        )
      ) continue;
      const observation = {
        artifact,
        satisfied: new Set<string>(),
        caveated: new Set<string>(),
        failed: new Set<string>(),
      };
      collectEvidenceKindsFromRecord(record, observation);
      collectEvidenceKindsFromRecord(receipt, observation);
      observationsByPath.set(path, observation);
    }
  }
  const observations = [...observationsByPath.values()];
  for (const kind of ARTIFACT_ACCEPTANCE_EVIDENCE_KINDS) {
    const covers = (status: "satisfied" | "caveated") => hasDistinctAcceptanceCoverage(
      targets,
      observations.filter((item) => item[status].has(kind)),
      policy,
    );
    const satisfied = covers("satisfied");
    const caveated = covers("caveated");
    if (satisfied) output.satisfied.add(kind);
    if (caveated) output.caveated.add(kind);
    if (!satisfied && !caveated && observations.some((item) => item.failed.has(kind))) output.failed.add(kind);
  }
  return output;
}

function hasDistinctAcceptanceCoverage(
  targets: readonly Pick<ArtifactTarget, "kind" | "format">[],
  observations: readonly { readonly artifact: RuntimeStepArtifactRef }[],
  policy: Pick<RuntimeToolProgressPolicy, "expectedArtifactKind" | "expectedArtifactFormat">,
): boolean {
  const assigned = new Set<string>();
  const assign = (targetIndex: number): boolean => {
    if (targetIndex === targets.length) return true;
    for (const observation of observations) {
      const path = observation.artifact.path;
      if (assigned.has(path) || !artifactMatchesTarget(observation.artifact, targets[targetIndex], policy)) continue;
      assigned.add(path);
      if (assign(targetIndex + 1)) return true;
      assigned.delete(path);
    }
    return false;
  };
  return assign(0);
}

function evidenceKindSatisfiedByCompletionGate(
  kind: string,
  evidenceKinds: {
    readonly satisfied: ReadonlySet<string>;
    readonly caveated: ReadonlySet<string>;
    readonly failed: ReadonlySet<string>;
  },
): boolean {
  if (evidenceKinds.failed.has(kind)) return false;
  if (kind === "explicit_caveats") return evidenceKinds.satisfied.has(kind) || evidenceKinds.caveated.has(kind);
  return evidenceKinds.satisfied.has(kind);
}

function collectEvidenceKindsFromRecord(
  record: Record<string, unknown> | undefined,
  output: { readonly satisfied: Set<string>; readonly caveated: Set<string>; readonly failed: Set<string> },
): void {
  const evidenceKinds = runtimeEvidenceKindArrays(record);
  collectStringArray(evidenceKinds.satisfied, output.satisfied);
  collectStringArray(evidenceKinds.caveated, output.caveated);
  collectStringArray(evidenceKinds.failed, output.failed);
}

function collectStringArray(value: unknown, output: Set<string>): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (typeof item === "string" && item.trim().length > 0) output.add(item);
  }
}

function collectKnownArtifacts(evidence: readonly AgentLoopToolEvidence[]): RuntimeStepArtifactRef[] {
  const byPath = new Map<string, RuntimeStepArtifactRef>();
  for (const item of evidence) {
    if (item.isError) continue;
    for (const parsed of runtimeEvidenceRecordsFromToolResult(item.result)) {
      // Delivery selection refers to existing observed versions. Its output
      // artifacts are references, not new physical observations or producers.
      // Merging them would erase provenance and could revive stale identities.
      if (parsed.schema === "agentloop.deliverySelection/v1") continue;
      if (parsed.presence === "deleted" && typeof parsed.path === "string") { byPath.delete(parsed.path); continue; }
      // Broken historical character reads do not attest physical identity.
      if (parsed.schema === "agentloop.contentReferenceRead/v1" && parsed.bytes === undefined) continue;
      for (const artifact of artifactRecordsFromResult(parsed)) {
        const path = stringField(artifact, "path")
          ?? stringField(parsed, "path")
          ?? stringField(asRecord(parsed.output), "path");
        if (path === undefined) continue;
        const previous = byPath.get(path);
        const observedSha256 = stringField(parsed, "sha256") ?? stringField(artifact, "sha256");
        if (["computer_read_file", "kernel_recovery_observe_file"].includes(item.toolName) && observedSha256 === undefined) continue;
        byPath.set(path, {
          path,
          sourceTool: ["computer_read_file", "kernel_recovery_observe_file"].includes(item.toolName)
            && previous !== undefined && previous.sha256 === observedSha256 ? previous.sourceTool : item.toolName,
          toolCallId: item.toolCallId,
          bytes: numberField(parsed, "bytes") ?? numberField(artifact, "bytes") ?? previous?.bytes,
          // A new materializing action without a digest starts a revision with
          // unknown identity. Carrying the prior digest forward would make an
          // earlier acceptance receipt appear to validate the new bytes.
          sha256: observedSha256 ?? (item.toolName === "verify_artifact_acceptance" ? previous?.sha256 : undefined),
          artifactKind: stringField(parsed, "artifactKind")
            ?? stringField(parsed, "kind")
            ?? stringField(artifact, "artifactKind")
            ?? stringField(artifact, "kind")
            ?? previous?.artifactKind,
          acceptanceProfile: stringField(parsed, "acceptanceProfile")
            ?? stringField(artifact, "acceptanceProfile")
            ?? previous?.acceptanceProfile,
        });
      }
    }
  }
  return [...byPath.values()];
}

function classifyWorkProduct(
  evidence: readonly AgentLoopToolEvidence[],
  policy: RuntimeToolProgressPolicy,
  evidenceKinds: {
    readonly satisfied: ReadonlySet<string>;
    readonly caveated: ReadonlySet<string>;
    readonly failed: ReadonlySet<string>;
  },
): RuntimeStepWorkProductState {
  // A file produced while completing a conversation or source-evidence step is
  // auxiliary evidence unless the current contract actually asks for an
  // artifact. Do not let a helper script become a fictional final deliverable
  // merely because it was written by a work-product-capable tool.
  const tracksArtifactDelivery = policy.expectedArtifactKind !== undefined
    || policy.expectedArtifactFormat !== undefined
    || policy.artifactTargets !== undefined
    || policy.requiredEvidenceKinds.some((kind) => ARTIFACT_WORK_PRODUCT_EVIDENCE_KINDS.has(kind));
  const artifacts = tracksArtifactDelivery
    ? collectKnownArtifacts(evidence)
      .filter((artifact) => WORK_PRODUCT_TOOL_NAMES.has(artifact.sourceTool))
    : [];
  const acceptanceRequired = policy.requiredEvidenceKinds.includes("artifact_acceptance");
  const prerequisiteArtifactOrderSatisfied = artifactPrerequisiteOrderSatisfied(evidence, policy);
  const acceptanceEligibleArtifacts = acceptanceRequired
    ? artifacts.filter((artifact) => isAcceptanceDeliverableArtifact(artifact, policy))
    : artifacts;
  // A report written before a required Skill workflow fact is a process
  // artifact.  File-format validation can still inspect it, but cannot turn
  // it into delivery proof after the fact: author a new report from the
  // completed workflow result and validate that revision instead.
  // Only explicit structured targets require all-target coverage. Legacy
  // single-target policies retain their established receipt semantics; many
  // historical producer receipts do not carry a byte count here.
  const targetCoverageSatisfied = policy.artifactTargets === undefined || policy.artifactTargets.length === 0
    || hasDistinctArtifactCoverage(
      policy.artifactTargets,
      acceptanceEligibleArtifacts.filter((artifact) => (artifact.bytes ?? 0) > 0),
      (artifact, target) => artifactMatchesTarget(artifact, target, policy),
    );
  const deliverableArtifacts = prerequisiteArtifactOrderSatisfied && targetCoverageSatisfied
    ? acceptanceEligibleArtifacts
    : [];
  const processArtifacts = prerequisiteArtifactOrderSatisfied
    ? acceptanceRequired
      ? artifacts.filter((artifact) => !isAcceptanceDeliverableArtifact(artifact, policy))
      : []
    : artifacts;
  const acceptanceSatisfied = prerequisiteArtifactOrderSatisfied
    && (evidenceKinds.satisfied.has("artifact_acceptance") || evidenceKinds.caveated.has("artifact_acceptance"))
    && !evidenceKinds.failed.has("artifact_acceptance");
  const status: RuntimeStepWorkProductStatus = deliverableArtifacts.length > 0 && acceptanceSatisfied
    ? "accepted"
    : deliverableArtifacts.length > 0
    ? "deliverable_available"
    : processArtifacts.length > 0
    ? "process_artifact_available"
    : "none";
  return {
    schema: "agentloop.runtimeStepWorkProductState/v1",
    status,
    acceptanceRequired,
    ...(policy.expectedArtifactKind === undefined ? {} : { expectedArtifactKind: policy.expectedArtifactKind }),
    ...(policy.expectedArtifactFormat === undefined ? {} : { expectedArtifactFormat: policy.expectedArtifactFormat }),
    ...(policy.artifactTargets === undefined ? {} : { artifactTargets: policy.artifactTargets }),
    deliverableArtifacts,
    processArtifacts,
  };
}

/**
 * Format is not artifact identity: four Markdown targets need four distinct
 * paths. A small bipartite match keeps legal cross-step adoption while
 * preventing one receipt/output from satisfying multiple obligations.
 */
function hasDistinctArtifactCoverage(
  targets: readonly ArtifactTarget[],
  artifacts: readonly RuntimeStepArtifactRef[],
  matches: (artifact: RuntimeStepArtifactRef, target: ArtifactTarget) => boolean,
): boolean {
  const byPath = [...new Map(artifacts.map((artifact) => [artifact.path, artifact])).values()];
  const assigned = new Set<string>();
  const assign = (targetIndex: number): boolean => {
    if (targetIndex === targets.length) return true;
    for (const artifact of byPath) {
      if (assigned.has(artifact.path) || !matches(artifact, targets[targetIndex]!)) continue;
      assigned.add(artifact.path);
      if (assign(targetIndex + 1)) return true;
      assigned.delete(artifact.path);
    }
    return false;
  };
  return assign(0);
}

function artifactPrerequisiteOrderSatisfied(
  evidence: readonly AgentLoopToolEvidence[],
  policy: RuntimeToolProgressPolicy,
): boolean {
  if (policy.artifactDeliveryRequired !== true || policy.workflowEvidenceActions.length === 0) return true;
  const requiredKinds = new Set(policy.requiredEvidenceKinds);
  const prerequisiteKinds = new Set(policy.workflowEvidenceActions
    .flatMap((action) => action.producesEvidenceKinds)
    .filter((kind) => requiredKinds.has(kind)));
  if (prerequisiteKinds.size === 0) return true;
  const lastPrerequisiteIndex = evidence.reduce((last, item, index) =>
    item.isError || !toolEvidenceSatisfiesDeclaredWorkflowAction(item, policy.workflowEvidenceActions, prerequisiteKinds) ? last : index,
  -1);
  if (lastPrerequisiteIndex < 0) return false;
  return evidence.slice(lastPrerequisiteIndex + 1).some((item) =>
    !item.isError
    && WORK_PRODUCT_TOOL_NAMES.has(item.toolName)
    && artifactRefFromEvidence(item) !== undefined
    && item.toolName !== "verify_artifact_acceptance"
  );
}

function toolEvidenceSatisfiesDeclaredWorkflowAction(
  evidence: AgentLoopToolEvidence,
  actions: readonly RuntimeWorkflowEvidenceAction[],
  kinds: ReadonlySet<string>,
): boolean {
  return declaredWorkflowEvidenceRecords(evidence, actions).some((record) => {
    const receiptKinds = runtimeEvidenceKindArrays(record).satisfied;
    return actions.some((action) =>
      workflowRecordMatchesAction(record, action)
      && action.producesEvidenceKinds.some((kind) => kinds.has(kind) && receiptKinds.includes(kind))
    );
  });
}

function workflowRecordMatchesAction(record: Record<string, unknown>, action: RuntimeWorkflowEvidenceAction): boolean {
  const skill = asRecord(record.skill);
  return skill?.skillName === action.skillName && skill.executorId === action.executorId && skill.actionId === action.actionId;
}

function declaredWorkflowEvidenceRecords(evidence: AgentLoopToolEvidence, actions: readonly RuntimeWorkflowEvidenceAction[]): readonly Record<string, unknown>[] {
  if (evidence.toolName !== "computer_run_command") return [];
  return runtimeEvidenceRecordsFromToolResult(evidence.result).filter(record =>
    record.schema === "agentloop.skillWorkflowEvidenceReceipt/v1" && actions.some(action => workflowRecordMatchesAction(record, action)));
}

function isAcceptanceDeliverableArtifact(
  artifact: RuntimeStepArtifactRef,
  policy: RuntimeToolProgressPolicy,
): boolean {
  // A converter's output and a tool-provided acceptance profile establish
  // inspectability, not that this is the artifact the current Step promised
  // to deliver. Check the Step-owned target before either shortcut can make
  // an intermediate format eligible for automatic acceptance.
  if (policy.expectedArtifactKind !== undefined || policy.expectedArtifactFormat !== undefined || policy.artifactTargets !== undefined) {
    if (!artifactTargetsForPolicy(policy).some((target) => artifactMatchesTarget(artifact, target, policy))) return false;
    // Once the Step explicitly owns the requested artifact kind, a matching
    // source file is no longer merely a build input.  In particular, code
    // delivery must make a matching .py/.js/etc. eligible for Runtime-owned
    // acceptance instead of forcing the model to manufacture a non-source
    // wrapper (for example HTML) just to cross the delivery boundary.
    return true;
  }
  if (artifact.acceptanceProfile !== undefined) return true;
  if (artifact.sourceTool === "convert_artifact") return true;
  if (artifact.artifactKind !== undefined && artifact.artifactKind !== "code" && artifact.artifactKind !== "source") return true;
  return !isSourceArtifactPath(artifact.path)
    && !/(?:^|[\\/])(?:makefile|dockerfile)$/i.test(artifact.path);
}

function artifactTargetsForPolicy(policy: Pick<RuntimeToolProgressPolicy, "artifactTargets" | "expectedArtifactKind" | "expectedArtifactFormat">): readonly Pick<ArtifactTarget, "kind" | "format">[] {
  if (policy.artifactTargets !== undefined && policy.artifactTargets.length > 0) return policy.artifactTargets;
  if (policy.expectedArtifactKind === undefined && policy.expectedArtifactFormat === undefined) return [];
  return [{ kind: policy.expectedArtifactKind ?? "generic_file", ...(policy.expectedArtifactFormat === undefined ? {} : { format: policy.expectedArtifactFormat }) }];
}

function artifactMatchesTarget(
  artifact: Pick<RuntimeStepArtifactRef, "path" | "artifactKind">,
  target: Pick<ArtifactTarget, "kind" | "format"> | undefined,
  policy: Pick<RuntimeToolProgressPolicy, "expectedArtifactKind" | "expectedArtifactFormat">,
): boolean {
  return artifactMatchesExpectedTarget(
    artifact,
    target?.kind ?? policy.expectedArtifactKind,
    target?.format ?? policy.expectedArtifactFormat,
  );
}

function formatEvidenceCompletionDelivery(input: {
  readonly caveatedEvidenceKinds: readonly string[];
  readonly artifacts: readonly RuntimeStepArtifactRef[];
  readonly language: "zh" | "en";
}): string {
  if (input.language === "zh") {
    const lines = ["已完成并通过当前步骤的验收检查。"];
    if (input.artifacts.length > 0) {
      lines.push(`产物：${input.artifacts.map(formatArtifactDeliveryRef).join("；")}。`);
    }
    if (input.caveatedEvidenceKinds.length > 0) {
      lines.push("注意：部分验收项带有保留说明，详情见运行记录。");
    }
    return lines.join("\n");
  }

  const lines = ["Done and verified for the current step."];
  if (input.artifacts.length > 0) {
    lines.push(`Artifact: ${input.artifacts.map(formatArtifactDeliveryRef).join("; ")}.`);
  }
  if (input.caveatedEvidenceKinds.length > 0) {
    lines.push("Note: Some acceptance checks include caveats; see the run record for details.");
  }
  return lines.join("\n");
}

function formatArtifactDeliveryRef(artifact: RuntimeStepArtifactRef): string {
  return [
    artifact.path,
    artifact.artifactKind === undefined ? undefined : artifact.artifactKind,
    artifact.bytes === undefined ? undefined : `${artifact.bytes} bytes`,
  ].filter((item): item is string => item !== undefined).join(" ");
}

function preferredDeliveryLanguage(text: string | undefined): "zh" | "en" {
  return text !== undefined && /[\u3400-\u9fff]/u.test(text) ? "zh" : "en";
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function artifactRecordsFromResult(record: Record<string, unknown>): readonly Record<string, unknown>[] {
  if (record.schema === "agentloop.artifactRegistration/v1" && Array.isArray(record.artifacts)) return record.artifacts.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined);
  const records: Record<string, unknown>[] = [];
  const artifactReceipt = asRecord(record.artifactReceipt);
  const artifact = asRecord(record.artifact) ?? asRecord(artifactReceipt?.artifact);
  if (artifact !== undefined) records.push(artifact);
  const artifactPath = stringField(record, "artifact");
  if (artifactPath !== undefined) records.push({ path: artifactPath });
  const path = stringField(record, "path") ?? stringField(asRecord(record.output), "path");
  if (path !== undefined) records.push(record);
  if (Array.isArray(record.changes)) {
    for (const change of record.changes) {
      const changeRecord = asRecord(change);
      if (changeRecord !== undefined && stringField(changeRecord, "path") !== undefined) records.push(changeRecord);
    }
  }
  if (Array.isArray(record.artifactReceipts)) {
    for (const receipt of record.artifactReceipts) {
      const artifact = asRecord(asRecord(receipt)?.artifact);
      if (artifact !== undefined) records.push(artifact);
    }
  }
  if (Array.isArray(record.outputArtifacts)) {
    for (const value of record.outputArtifacts) {
      const artifact = asRecord(value);
      if (artifact && typeof artifact.path === "string") records.push(artifact);
    }
  }
  if (Array.isArray(record.fileChanges)) {
    for (const item of record.fileChanges) {
      const fileChange = asRecord(item);
      if (fileChange !== undefined && stringField(fileChange, "path") !== undefined) records.push(fileChange);
    }
  }
  return records;
}

function nextActionForEvidenceGap(input: {
  readonly missingRequiredEvidenceKinds: readonly string[];
  readonly satisfiedEvidenceKinds: readonly string[];
  readonly failedEvidenceKinds: readonly string[];
  readonly recentActionableDiagnostic?: boolean;
  readonly recentComputationBindingMismatch?: boolean;
  readonly pendingComputation?: RuntimeStepEvidenceState["pendingComputation"];
  readonly workProduct: RuntimeStepWorkProductState;
  readonly policy: RuntimeToolProgressPolicy;
}): RuntimeStepNextAction {
  const missing = new Set(input.missingRequiredEvidenceKinds);
  const satisfied = new Set(input.satisfiedEvidenceKinds);
  const prerequisiteAction = pendingWorkflowEvidenceAction(input.policy, missing);
  if (prerequisiteAction !== undefined) return "produce_required_evidence";
  if (input.recentComputationBindingMismatch === true && hasAnyTool(input.policy, ["computer_run_command"])) {
    return "repair_computation_binding";
  }
  if (input.pendingComputation !== undefined && hasAnyTool(input.policy, ["computer_run_command"])
    && (!input.recentActionableDiagnostic || input.pendingComputation.sourceMutationCount > 0)) {
    return "execute_repaired_computation";
  }
  if (input.recentActionableDiagnostic === true && hasAnyTool(input.policy, ["computer_patch_file", "computer_write_file"])) {
    return "repair_artifact_source";
  }
  // A source/script artifact already produced for this leaf is current work
  // evidence.  When it can produce the requested deliverable, execute it
  // before asking the model to reacquire semantic source material merely
  // because the final artifact receipt is still absent.
  if (
    input.workProduct.status === "process_artifact_available"
    && (missing.has("artifact_path") || missing.has("artifact_non_empty"))
    && hasArtifactProducer(input.policy)
  ) {
    return "produce_artifact";
  }
  if (
    missing.has("structured_extraction_artifact")
    && satisfied.has("source_summary")
    && !missing.has("source_urls")
    && !missing.has("schema_summary")
    && hasAnyTool(input.policy, ["materialize_result_json"])
  ) {
    return "materialize_runtime_result_evidence";
  }
  if (
    missing.has("source_summary")
    || missing.has("source_urls")
    || missing.has("schema_summary")
    || missing.has("record_counts")
    || missing.has("structured_extraction_artifact")
  ) {
    if (
      (missing.has("record_counts") || missing.has("structured_extraction_artifact"))
      && satisfied.has("source_summary")
      && !missing.has("source_urls")
      && !missing.has("schema_summary")
      && hasAnyTool(input.policy, SOURCE_EVIDENCE_PRODUCER_TOOL_NAMES)
    ) {
      return "produce_required_evidence";
    }
    return "acquire_source_evidence";
  }
  if (
    input.workProduct.status === "deliverable_available"
    && (missing.has("artifact_acceptance") || missing.has("artifact_openable") || missing.has("format_matches_request"))
    && hasAnyTool(input.policy, ["verify_artifact_acceptance"])
  ) {
    return "verify_existing_artifact";
  }
  if (
    input.workProduct.status === "deliverable_available"
    && [...missing].every((kind) =>
      kind === "artifact_acceptance"
      || kind === "artifact_openable"
      || kind === "format_matches_request"
      || kind === "delivery_receipt"
    )
  ) {
    return "submit_completion_candidate";
  }
  if ((missing.has("artifact_path") || missing.has("artifact_non_empty")) && hasArtifactProducer(input.policy)) {
    return "produce_artifact";
  }
  if ([...missing].every((kind) => CANDIDATE_CONTAINED_EVIDENCE_KINDS.has(kind))) {
    return "submit_completion_candidate";
  }
  return "produce_required_evidence";
}

function evidenceProducingToolsForAction(
  action: RuntimeStepNextAction,
  policy: RuntimeToolProgressPolicy,
): string[] {
  const tools = policy.evidenceProducingToolNames;
  switch (action) {
    case "acquire_source_evidence":
      return [];
    case "materialize_runtime_result_evidence":
      return tools.filter((name) => name === "materialize_result_json");
    case "produce_artifact":
      return tools.filter((name) =>
        name === "computer_patch_file"
        || name === "computer_write_file"
        || name === "computer_run_command"
        || name === "convert_artifact"
      );
    case "verify_existing_artifact":
      return tools.filter((name) => name === "verify_artifact_acceptance");
    case "repair_command_contract":
    case "repair_artifact_source":
      return tools.filter((name) =>
        name === "computer_patch_file"
        || name === "computer_write_file"
        || name === "computer_run_command"
        || name === "verify_artifact_acceptance"
      );
    case "repair_computation_binding":
    case "execute_repaired_computation":
      return tools.filter((name) => name === "computer_run_command");
    case "submit_completion_candidate":
      return [];
    case "produce_required_evidence":
      return [...tools];
  }
  return [];
}

function pendingWorkflowEvidenceAction(
  policy: RuntimeToolProgressPolicy,
  missing: ReadonlySet<string>,
): RuntimeWorkflowEvidenceAction | undefined {
  return policy.workflowEvidenceActions.find((action) =>
    action.producesEvidenceKinds.some((kind) => missing.has(kind))
  );
}

function hasArtifactProducer(policy: RuntimeToolProgressPolicy): boolean {
  return hasAnyTool(policy, [
    "computer_patch_file",
    "computer_write_file",
    "computer_run_command",
    "convert_artifact",
  ]);
}

const SOURCE_EVIDENCE_PRODUCER_TOOL_NAMES = [
  "computer_write_file",
  "computer_run_command",
  "computer_inspect_table",
  "extract_source_tables",
  "visible_extract_tables",
] as const;

function hasAnyTool(policy: RuntimeToolProgressPolicy, names: readonly string[]): boolean {
  return names.some((name) => policy.evidenceProducingToolNames.includes(name));
}

function instructionForStepState(input: {
  readonly workProduct: RuntimeStepWorkProductState;
  readonly nextAction: RuntimeStepNextAction;
  readonly recentActionableDiagnostic: boolean;
  readonly recentComputationBindingMismatch: boolean;
  readonly diagnostics: readonly RuntimeComputationDiagnostic[];
  readonly pendingComputation?: RuntimeStepEvidenceState["pendingComputation"];
  readonly recentPatchPreconditionFailure: boolean;
  readonly evidenceProducingToolNames: readonly string[];
  readonly requiredWorkflowAction?: RuntimeWorkflowEvidenceAction;
}): string {
  const lines = [
    "This current-step semantic state is advisory context for choosing a tool; it does not restrict otherwise authorized tools.",
    `Work product status is ${input.workProduct.status}.`,
  ];
  if (input.diagnostics.length > 0) lines.push("Computation declarations with diagnostics remain unverified. Execution success, physical checks, assessment eligibility, semantic approval and formal delivery are separate facts. Do not repeat a successful mutation solely to remove a declaration diagnostic. Assessment must compare claims against authorized sources; an unverified observation is not authenticated computation evidence.");
  if (input.workProduct.expectedArtifactKind !== undefined) {
    lines.push(`The requested final artifact kind is ${input.workProduct.expectedArtifactKind}.`);
  }
  if (input.workProduct.expectedArtifactFormat !== undefined) {
    lines.push(`The requested final artifact format is ${input.workProduct.expectedArtifactFormat}.`);
  }
  if (input.requiredWorkflowAction !== undefined) {
    const action = input.requiredWorkflowAction;
    lines.push(`Run the declared Skill workflow action ${action.skillName}/${action.actionId} before authoring or accepting a deliverable that depends on ${action.producesEvidenceKinds.join(", ")}.`);
    lines.push(`Invoke ${action.command} ${action.script} ${action.args.join(" ")} from the ${action.skillName} Skill command root, with the exact persisted upstream artifact as its declared input.`);
  }
  if (input.recentPatchPreconditionFailure) {
    lines.push("The last patch failed because its patch precondition did not match the current file.");
    lines.push("When patchRecovery is present, review its current content and anchor candidates, then form new hunks with current.revisionId; never just swap the revision on old hunks. Otherwise read that exact patch target once to rebase the edit. If the non-empty expected block is unique but its line number shifted, use computer_patch_file with match=\"unique\"; never guess a new line number. Then patch, write, run, or verify; do not broaden into directory listing or reference search.");
    return lines.join(" ");
  }
  if (input.nextAction === "repair_computation_binding") {
    lines.push("A computation result was produced, but its source binding did not match the declared computationInputs.");
    lines.push("Reconcile the required computation against authorized immutable inputs and their current versions. stdout inputRefs and sourceResultId are unverified claims, never authorization or source identity. Correct the declaration or implementation against those inputs before executing the necessary repair; preserve the prior execution and file effects.");
    return lines.join(" ");
  }
  if (input.nextAction === "execute_repaired_computation") {
    lines.push(`Computation ${input.pendingComputation!.toolCallId} has no verified successful result after ${input.pendingComputation!.sourceMutationCount} source edit(s).`);
    lines.push("The committed source is available; writing or renaming another script does not execute it. Run the computation with its declared computationInputs and emit agentloop.commandComputation/v1 with matching inputRefs and non-empty facts, inspect the returned output, then publish the derived facts. An unrelated successful command does not verify this computation.");
    return lines.join(" ");
  }
  if (input.nextAction === "repair_artifact_source") {
    lines.push("A recent validator, build, render, parser, or acceptance result already named a concrete artifact diagnostic.");
    lines.push("Prefer patching, running, or verifying next; read only when it is needed to resolve the diagnostic.");
    return lines.join(" ");
  }
  switch (input.nextAction) {
    case "verify_existing_artifact":
      lines.push("A deliverable artifact exists, but required artifact acceptance is still missing.");
      lines.push("Prefer verifying the artifact next; avoid rereading it solely to decide whether verification is needed.");
      break;
    case "produce_artifact":
      if (input.workProduct.status === "process_artifact_available") {
        lines.push("Process artifacts already exist, but they are not the final deliverable.");
        lines.push("Run/build/render/convert them into the requested artifact kind, or write the final requested artifact directly.");
      } else {
        lines.push("Produce the requested artifact with an evidence-producing tool.");
      }
      break;
    case "materialize_runtime_result_evidence":
      lines.push("Materialize the authorized JSON Runtime Result set with materialize_result_json. Do not recreate or aggregate those Results with computer_write_file.");
      break;
    case "acquire_source_evidence":
      lines.push("Acquire only the missing source evidence required by the current evidence contract.");
      break;
    case "submit_completion_candidate":
      lines.push("Required tool receipts are present. This permits candidate assessment, not semantic completion or coverage of the requested facts.");
      lines.push("If the current Step's requested facts and delivery are covered, submit a truthful completion candidate with required receipts and honest caveats for Assessment. Otherwise use the available tools to address missing facts within this Step's scope.");
      break;
    case "produce_required_evidence":
      lines.push("Produce the missing required evidence with one of the listed evidence-producing tools.");
      break;
  }
  if (input.evidenceProducingToolNames.length > 0) {
    lines.push(`Allowed next evidence-producing tools: ${input.evidenceProducingToolNames.join(", ")}.`);
  }
  return lines.join(" ");
}

export function evaluateRuntimeToolProgress(input: {
  readonly policy?: RuntimeToolProgressPolicy;
  readonly state: RuntimeToolProgressState;
  readonly inGrace: boolean;
  readonly calls: readonly ModelToolCall[];
  readonly priorEvidence?: readonly AgentLoopToolEvidence[];
}): RuntimeToolProgressDecision {
  const policy = input.policy;
  if (policy === undefined || input.calls.length === 0) {
    return { state: input.state };
  }
  const priorEvidence = input.priorEvidence ?? [];
  const current = deriveRuntimeStepEvidenceState({ policy, evidence: priorEvidence })!;
  const workProduct = current.workProduct;
  const missingRequiredEvidenceKinds = current.missingRequiredEvidenceKinds;
  const recentComputationBindingMismatch = current.recentComputationBindingMismatch;
  const nextAction = current.nextAction;
  const recentActionableDiagnostic = current.recentActionableDiagnostic;
  const recentPatchPreconditionFailure = hasRecentPatchPreconditionFailure(priorEvidence);
  const recentPatchRebaseReadAfterPreconditionFailure = hasRecentPatchRebaseReadAfterPreconditionFailure(priorEvidence);
  const allExploratory = input.calls.every((call) => policy.exploratoryToolNames.includes(call.name));
  const hasEvidenceProducer = input.calls.some((call) => policy.evidenceProducingToolNames.includes(call.name));
  const hasSetupOnly = input.calls.every((call) => policy.setupToolNames.includes(call.name));
  if (hasSetupOnly) return { state: input.state };
  if (!allExploratory || hasEvidenceProducer) {
    return {
      state: {
        exploratoryOnlyGraceSteps: 0,
        exploratoryOnlyRejections: input.state.exploratoryOnlyRejections,
        exploratoryOnlyPrimarySteps: 0,
        exploratoryOnlyPrimaryRejections: input.state.exploratoryOnlyPrimaryRejections,
        diagnosticExploratoryRejections: input.state.diagnosticExploratoryRejections,
        nonDeliverableSourceMutationRejections: 0,
      },
    };
  }

  if (
    recentPatchPreconditionFailure
    && callsAreTargetedPatchRebaseReads(input.calls, priorEvidence)
  ) {
    return { state: input.state };
  }

  if (recentActionableDiagnostic) {
    const diagnosticExploratoryRejections = input.state.diagnosticExploratoryRejections + 1;
    return {
      progressHint: policy.diagnosticRepairDirective,
      state: {
        ...input.state,
        diagnosticExploratoryRejections,
      },
    };
  }

  if (workProduct.status === "process_artifact_available" && nextAction !== "acquire_source_evidence") {
    const exploratoryOnlyRejections = input.state.exploratoryOnlyRejections + 1;
    return {
      progressHint: intermediateArtifactProductionRepairDirective(policy),
      state: {
        ...input.state,
        exploratoryOnlyRejections,
      },
    };
  }

  if (workProduct.status === "deliverable_available" && nextAction !== "acquire_source_evidence") {
    const exploratoryOnlyRejections = input.state.exploratoryOnlyRejections + 1;
    return {
      progressHint: artifactAcceptanceRepairDirective(policy),
      state: {
        ...input.state,
        exploratoryOnlyRejections,
      },
    };
  }

  if (!input.inGrace) {
    const exploratoryOnlyPrimarySteps = input.state.exploratoryOnlyPrimarySteps + 1;
    if (exploratoryOnlyPrimarySteps <= policy.maxExploratoryPrimarySteps) {
      return {
        state: { ...input.state, exploratoryOnlyPrimarySteps },
      };
    }
    const exploratoryOnlyPrimaryRejections = input.state.exploratoryOnlyPrimaryRejections + 1;
    return {
      progressHint: policy.repairDirective,
      state: {
        ...input.state,
        exploratoryOnlyPrimarySteps,
        exploratoryOnlyPrimaryRejections,
      },
    };
  }

  const exploratoryOnlyGraceSteps = input.state.exploratoryOnlyGraceSteps + 1;
  if (exploratoryOnlyGraceSteps <= policy.maxExploratoryGraceSteps) {
    return {
      state: { ...input.state, exploratoryOnlyGraceSteps },
    };
  }

  const exploratoryOnlyRejections = input.state.exploratoryOnlyRejections + 1;
  return {
    progressHint: policy.repairDirective,
    state: {
      ...input.state,
      exploratoryOnlyGraceSteps,
      exploratoryOnlyRejections,
    },
  };
}

function intermediateArtifactProductionRepairDirective(policy: RuntimeToolProgressPolicy): string {
  return [
    "<runtime_artifact_source_production_hint>",
    "The current artifact-producing step has intermediate artifact/source files, but no final deliverable artifact evidence yet.",
    "Recommended next move: consume any needed intermediate evidence, then run the build/render script or command, write the requested final artifact, convert the source into the requested artifact format, or materialize the final artifact.",
    "This is progress advice, not a restriction on otherwise authorized tools.",
    `Required evidence kinds: ${policy.requiredEvidenceKinds.length === 0 ? "unspecified" : policy.requiredEvidenceKinds.join(", ")}.`,
    "</runtime_artifact_source_production_hint>",
  ].join("\n");
}

function artifactAcceptanceRepairDirective(policy: RuntimeToolProgressPolicy): string {
  return [
    "<runtime_artifact_acceptance_hint>",
    "The current artifact-producing step already has artifact_path evidence, but artifact_acceptance is still missing.",
    "Recommended next move: call verify_artifact_acceptance for the produced artifact, or use an evidence-producing tool to patch a known incomplete artifact source before verifying.",
    "This is progress advice, not a restriction on otherwise authorized tools.",
    `Required evidence kinds: ${policy.requiredEvidenceKinds.length === 0 ? "unspecified" : policy.requiredEvidenceKinds.join(", ")}.`,
    "</runtime_artifact_acceptance_hint>",
  ].join("\n");
}

const WORK_PRODUCT_TOOL_NAMES = new Set([
  "register_artifacts",
  "computer_write_file",
  "computer_patch_file",
  "computer_run_command",
  "convert_artifact",
  "verify_artifact_acceptance",
]);

function artifactRefFromEvidence(evidence: AgentLoopToolEvidence): RuntimeStepArtifactRef | undefined {
  const parsed = parseToolEvidenceRecord(evidence);
  if (parsed === undefined) return undefined;
  const artifact = artifactRecordsFromResult(parsed)[0];
  const path = stringField(parsed, "path")
    ?? stringField(artifact, "path")
    ?? stringField(asRecord(parsed.output), "path");
  if (path === undefined) return undefined;
  return {
    path,
    sourceTool: evidence.toolName,
    toolCallId: evidence.toolCallId,
    bytes: numberField(parsed, "bytes") ?? numberField(artifact, "bytes"),
    sha256: stringField(parsed, "sha256") ?? stringField(artifact, "sha256"),
    artifactKind: stringField(parsed, "artifactKind")
      ?? stringField(parsed, "kind")
      ?? stringField(artifact, "artifactKind")
      ?? stringField(artifact, "kind"),
    acceptanceProfile: stringField(parsed, "acceptanceProfile")
      ?? stringField(artifact, "acceptanceProfile"),
  };
}

export function artifactMatchesExpectedKind(
  artifact: Pick<RuntimeStepArtifactRef, "path" | "artifactKind">,
  expected: string,
): boolean {
  if (artifact.artifactKind !== undefined) {
    if (artifactKindMatchesExpected(artifact.artifactKind, expected)) return true;
    // Older receipts used generic_file for source files. Keep those receipts
    // usable only when the path independently proves it is source code.
    return normalizeArtifactKind(artifact.artifactKind) === "generic_file"
      && normalizeArtifactKind(expected) === "code"
      && artifactPathMatchesExpectedKind(artifact.path, expected);
  }
  return artifactPathMatchesExpectedKind(artifact.path, expected);
}

/**
 * A delivery target has two independent dimensions: semantic family and
 * concrete output format.  A generic document must not satisfy an explicit
 * PDF target merely because both are user-facing files.
 */
export function artifactMatchesExpectedTarget(
  artifact: Pick<RuntimeStepArtifactRef, "path" | "artifactKind">,
  expectedArtifactKind?: string,
  expectedArtifactFormat?: string,
): boolean {
  // A model or an older Plan can put a semantic family such as
  // `presentation` in the format slot. Interpret that as a category
  // constraint, never as a literal extension; an explicit physical format
  // such as `pdf` remains strict.
  const formatFamily = expectedArtifactFormat === undefined
    ? undefined
    : semanticArtifactFamily(expectedArtifactFormat);
  const effectiveArtifactKind = expectedArtifactKind ?? formatFamily;
  if (effectiveArtifactKind !== undefined && !artifactMatchesExpectedKind(artifact, effectiveArtifactKind)) return false;
  if (expectedArtifactFormat === undefined || formatFamily !== undefined) return true;
  const extension = pathExtension(artifact.path);
  return extension !== undefined
    && canonicalArtifactFormatFamily(extension) === canonicalArtifactFormatFamily(expectedArtifactFormat);
}

/** A format constraint must admit a physical filename in its declared family. */
export function artifactFormatMatchesKind(format: string, kind: string): boolean {
  const extension = format.trim().toLowerCase().replace(/^\./u, "");
  return /^[a-z0-9][a-z0-9_-]*$/u.test(extension)
    && semanticArtifactFamily(extension) === undefined
    && artifactMatchesExpectedTarget({ path: `output.${extension}` }, kind, extension);
}

function artifactKindMatchesExpected(actual: string, expected: string): boolean {
  const normalizedActual = normalizeArtifactKind(actual);
  const normalizedExpected = normalizeArtifactKind(expected);
  if (normalizedActual === normalizedExpected) return true;
  if (normalizedExpected === "document") {
    return normalizedActual === "spreadsheet"
      || normalizedActual === "presentation"
      || isDocumentFormat(normalizedActual)
      || normalizedActual === "generic_file";
  }
  if (normalizedExpected === "code") {
    return normalizedActual === "code";
  }
  if (normalizedExpected === "presentation") return normalizedActual === "pptx";
  if (normalizedExpected === "spreadsheet") return normalizedActual === "xlsx" || normalizedActual === "csv";
  if (normalizedExpected === "image") return normalizedActual === "svg";
  if (normalizedExpected === "audio") return normalizedActual === "audio";
  return false;
}

function artifactPathMatchesExpectedKind(path: string, expected: string): boolean {
  const normalizedExpected = normalizeArtifactKind(expected);
  const extension = pathExtension(path);
  if (extension === undefined) return false;
  switch (normalizedExpected) {
    case "html":
      return extension === ".html" || extension === ".htm";
    case "document":
      return isDocumentFormat(extension);
    case "word":
      return canonicalArtifactFormatFamily(extension) === "word";
    case "presentation":
      return extension === ".pptx";
    case "spreadsheet":
      return extension === ".xlsx" || extension === ".csv";
    case "image":
      return extension === ".png" || extension === ".jpg" || extension === ".jpeg" || extension === ".webp" || extension === ".gif" || extension === ".svg";
    case "audio":
      return [".aac", ".flac", ".m4a", ".mp3", ".oga", ".ogg", ".opus", ".wav", ".weba"].includes(extension);
    case "code":
      return extension === ".json" || isSourceArtifactPath(path) || /(?:^|[\\/])(?:makefile|dockerfile)$/i.test(path);
    default:
      return false;
  }
}

/** Broad document membership is independent of concrete format equivalence. */
function isDocumentFormat(format: string): boolean {
  return ["word", "pdf", "ppt", "pptx", "txt", "markdown", "xls", "xlsx", "csv", "html"]
    .includes(canonicalArtifactFormatFamily(format));
}

function normalizeArtifactKind(kind: string): string {
  const normalized = canonicalArtifactFormatFamily(kind);
  if (normalized === "htm") return "html";
  if (normalized === "md") return "markdown";
  if (normalized === "jpg" || normalized === "jpeg" || normalized === "png" || normalized === "webp" || normalized === "gif") return "image";
  if (["aac", "flac", "m4a", "mp3", "oga", "ogg", "opus", "wav", "weba"].includes(normalized)) return "audio";
  if (normalized === "word" || normalized === "pdf" || normalized === "txt") return normalized;
  if (normalized === "xlsx") return "spreadsheet";
  return normalized;
}

function pathExtension(path: string): string | undefined {
  const normalized = path.trim().toLowerCase();
  const slash = normalized.lastIndexOf("/");
  const basename = slash === -1 ? normalized : normalized.slice(slash + 1);
  const dot = basename.lastIndexOf(".");
  return dot > 0 ? basename.slice(dot) : undefined;
}

function parseToolEvidenceRecord(evidence: AgentLoopToolEvidence): Record<string, unknown> | undefined {
  return parseJsonRecord(evidence.result);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function numberField(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function hasRecentActionableDiagnostic(evidence: readonly AgentLoopToolEvidence[]): boolean {
  for (const item of [...evidence].reverse()) {
    if (item.toolName === "computer_write_file" || item.toolName === "computer_patch_file") return false;
    if (item.toolName !== "computer_run_command" && item.toolName !== "verify_artifact_acceptance") continue;
    return isActionableDiagnostic(item);
  }
  return false;
}

/** File creation alone says nothing about calculation intent. Only an explicit
 * computation invocation can create an obligation to execute a repair. */
function pendingComputationExecution(evidence: readonly AgentLoopToolEvidence[]): RuntimeStepEvidenceState["pendingComputation"] {
  let pending: RuntimeStepEvidenceState["pendingComputation"];
  for (const item of evidence) {
    if (item.toolName === "computer_run_command") {
      const record = parseToolEvidenceRecord(item);
      if (record === undefined) continue;
      const failure = asRecord(record.computationEvidenceFailure);
      if (failure?.remedy === "repair_command_contract") {
        // The operation did execute; a wrong declaration is not an obligation
        // to repeat a mutation or to fabricate immutable source data.
        continue;
      } else if (stringField(record, "computationEvidenceError") !== undefined) {
        pending = { toolCallId: item.toolCallId, sourceMutationCount: 0 };
      } else if (!item.isError && record.exitCode === 0
        && asRecord(record.computationReceipt)?.schema === "agentloop.commandComputationReceipt/v1") {
        pending = undefined;
      }
    } else if (pending !== undefined && !item.isError && (item.toolName === "computer_write_file" || item.toolName === "computer_patch_file")) {
      pending = { ...pending, sourceMutationCount: pending.sourceMutationCount + 1 };
    }
  }
  return pending;
}

function computationDiagnostics(evidence: readonly AgentLoopToolEvidence[]): RuntimeComputationDiagnostic[] {
  return evidence.flatMap(item => {
    if (item.toolName !== "computer_run_command") return [];
    const record = parseToolEvidenceRecord(item);
    const failure = asRecord(record?.computationEvidenceFailure);
    const error = stringField(record, "computationEvidenceError");
    if (!failure && !error) return [];
    const observation = asRecord(record?.computationObservation);
    return [{ toolCallId: item.toolCallId, ...(item.resultRef === undefined ? {} : { resultRef: item.resultRef }),
      kind: stringField(failure, "kind") ?? "legacy_computation_error", ...(error === undefined ? {} : { error }),
      authentication: "unverified" as const, applicability: "unknown" as const,
      outputs: Array.isArray(record?.outputArtifacts) ? record.outputArtifacts : Array.isArray(record?.fileChanges) ? record.fileChanges : [],
      ...(observation === undefined ? {} : { observation }) }];
  });
}

function hasRecentComputationBindingMismatch(evidence: readonly AgentLoopToolEvidence[]): boolean {
  for (const item of [...evidence].reverse()) {
    if (item.toolName === "computer_write_file" || item.toolName === "computer_patch_file") return false;
    if (item.toolName !== "computer_run_command") continue;
    const record = parseToolEvidenceRecord(item);
    if (asRecord(record?.computationEvidenceFailure)?.remedy === "repair_command_contract") return false;
    const observation = asRecord(record?.computationObservation);
    const binding = asRecord(observation?.binding);
    if (stringField(binding, "status") === "unverified") return true;
    const error = stringField(record, "computationEvidenceError");
    return error?.includes("source binding mismatched") === true;
  }
  return false;
}

const PATCH_REBASE_READ_TOOL_NAMES = new Set(["computer_read_file", "computer_read_files", "computer_read_json"]);

function hasRecentPatchPreconditionFailure(evidence: readonly AgentLoopToolEvidence[]): boolean {
  for (const item of [...evidence].reverse()) {
    if (PATCH_REBASE_READ_TOOL_NAMES.has(item.toolName)) return false;
    if (item.toolName === "computer_write_file" || item.toolName === "computer_run_command" || item.toolName === "verify_artifact_acceptance") return false;
    if (item.toolName !== "computer_patch_file") continue;
    return item.isError && isPatchPreconditionDiagnostic(item.result);
  }
  return false;
}

function hasRecentPatchRebaseReadAfterPreconditionFailure(evidence: readonly AgentLoopToolEvidence[]): boolean {
  let sawRecentRebaseRead = false;
  for (const item of [...evidence].reverse()) {
    if (!sawRecentRebaseRead) {
      if (!item.isError && PATCH_REBASE_READ_TOOL_NAMES.has(item.toolName)) {
        sawRecentRebaseRead = true;
        continue;
      }
      return false;
    }
    if (item.toolName === "computer_patch_file" && item.isError && isPatchPreconditionDiagnostic(item.result)) {
      return true;
    }
    if (
      item.toolName === "computer_write_file"
      || item.toolName === "computer_run_command"
      || item.toolName === "verify_artifact_acceptance"
    ) {
      return false;
    }
  }
  return false;
}

function callsAreTargetedPatchRebaseReads(
  calls: readonly ModelToolCall[],
  evidence: readonly AgentLoopToolEvidence[],
): boolean {
  if (calls.length === 0 || calls.some((call) => !PATCH_REBASE_READ_TOOL_NAMES.has(call.name))) return false;
  const knownPaths = new Set(collectKnownArtifacts(evidence).map((artifact) => artifact.path));
  if (knownPaths.size === 0) return false;
  return calls.every((call) => {
    const paths = readTargetPaths(call);
    return paths.length > 0 && paths.every((path) => knownPaths.has(path));
  });
}

function readTargetPaths(call: ModelToolCall): string[] {
  const args = asRecord(call.arguments);
  if (args === undefined) return [];
  const path = stringField(args, "path");
  if (path !== undefined) return [path];
  const paths = args.paths;
  if (!Array.isArray(paths)) return [];
  return paths.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function isPatchPreconditionDiagnostic(result: string): boolean {
  if (asRecord(parseJsonRecord(result)?.patchRecovery)?.schema === "agentloop.patchRecovery/v1") return true;
  return /unique expectedLines|file revision is stale|baseRevisionId (?:is unknown|does not belong)|expectedLines do not match the current file/iu.test(result);
}

function isActionableDiagnostic(evidence: AgentLoopToolEvidence): boolean {
  // A prepare rejection has no artifact inspection or execution result.
  // Changing file bytes cannot repair tool arguments or target ownership.
  if (evidence.failurePhase === "prepare" || evidence.invocationStatus === "rejected") return false;
  const result = parseToolEvidenceRecord(evidence);
  if (
    evidence.toolName === "computer_run_command"
    && typeof result?.computationEvidenceError === "string"
    && result.computationEvidenceError.trim().length > 0
  ) return asRecord(result?.computationEvidenceFailure)?.remedy !== "repair_command_contract";
  const text = toolEvidenceText(evidence);
  if (evidence.toolName === "verify_artifact_acceptance") {
    const verdicts = runtimeEvidenceRecordsFromToolResult(evidence.result)
      .map((record) => canonicalArtifactAcceptanceVerdict(record))
      .filter((verdict): verdict is string => verdict !== undefined);
    if (verdicts.some((verdict) => verdict === "rejected")) return true;
    if (verdicts.some((verdict) => verdict === "accepted" || verdict === "caveated")) return false;
    if (!evidence.isError) return false;
  }
  if (text.length === 0) return false;
  const hasDiagnostic =
    evidence.isError
    || /(?:"exitCode"\s*:\s*[1-9]\d*|Traceback|(?:[A-Z][A-Za-z0-9_]*Error|Exception):|validation failed|validator|preflight|parse|parser|syntax|error_count["']?\s*:\s*[1-9]|\berror\(s\)|failed evidence|artifact_acceptance)/u.test(text);
  if (!hasDiagnostic) return false;
  return /(?:line\s+\d+|column\s+\d+|position\s+\d+|slide[_\s-]*(?:index)?\s*\d+|rule["']?\s*:|suggested[_\s-]*fix|requires|missing|artifact[_\s-]*path|wrote\s+\S+\.[A-Za-z0-9]+|\.(?:pdf|png|jpe?g|webp|gif|svg|html?|md|txt|csv|json|docx?|pptx|xlsx)\b)/iu
    .test(text);
}

function toolEvidenceText(evidence: AgentLoopToolEvidence): string {
  try {
    const parsed = JSON.parse(evidence.result) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      return [
        typeof record.stdout === "string" ? record.stdout : "",
        typeof record.stderr === "string" ? record.stderr : "",
        JSON.stringify(record).slice(0, 8_000),
      ].join("\n");
    }
  } catch {
    // Fall through to raw text.
  }
  return evidence.result;
}
