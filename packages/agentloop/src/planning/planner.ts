import { canonicalRunStateRef } from "../runtime/canonical-run-state.ts";
import { canonicalContextSource } from "../runtime/current-canonical-context.ts";
import { encodeSelectedContext } from "../runtime/selected-context-encoding.ts";
import { assembleStageContext } from "../runtime/stage-context-assembly.ts";
import { USER_AUTHORITY_COPIES } from "../runtime/stage-context-sharing.ts";
import { projectUserAuthorityForPrompt } from "../runtime/user-authority.ts";
import { contextValueSource } from "../runtime/context-presentation.ts";
import { planningBasisDigest, planCandidateProgressKey } from "./planning-checkpoint.ts";
import { InitialPlanCompilationError, type InitialPlanningFailure } from "./initial-planning.ts";
import { planningCanonicalView, planningUserAuthority, planningProfileView } from "./decision-view.ts";
import { parseHostExecutionContexts } from "./execution-context.ts";
import { expandPlanDraft, PLAN_DRAFT_TOOL, PLAN_DRAFT_V2_TOOL, PLAN_DRAFT_FACT_FIELDS, type PlanDraft, type PlanDraftV2 } from "./plan-draft.ts";
import { readPlanDiagnostics, planDiagnostic, PLAN_FIELD_CORRECTION_TOOL, applyPlanFieldEdits, type PlanDiagnostic } from "./plan-diagnostics.ts";
import { observationHash } from "../runtime/observation-identity.ts";
import { renderPromptBlocks } from "../runtime/prompt-sections.ts";
import { AppError, badRequest } from "../shared/errors.ts";
import { canonicalArtifactFormatFamily } from "../shared/artifact-format.ts";
import { requireRecord, requireString, requireStringArray } from "../shared/validation.ts";
import type { ModelAdapter, ModelInvocation, ModelToolCall, RuntimeContextSnapshot, RuntimeEventSink } from "../runtime/contracts.ts";
import { completeWithStreaming } from "../runtime/model-streaming.ts";
import { buildUserAuthorityContext, USER_AUTHORITY_INSTRUCTION, USER_DELIVERY_SCOPE_INSTRUCTION } from "../runtime/user-authority.ts";
import { operationProfileCatalogForPlanning, operationProfilesForTaskUnderstanding } from "../runtime/operation-profiles.ts";
import { taskEvidencePolicyForTaskUnderstanding, uploadedSourcePlanningContext, type TaskEvidencePolicy, type TaskIntentClassification } from "../runtime/task-intent.ts";
import { buildDynamicSystemPromptRepresentation, formatPracticePromptAugmentation, buildTaskProfile, type PlanTopologyRequirement, type TaskProfile } from "../runtime/dynamic-prompt.ts";
import { formatAvailableSkills } from "../skills/skill-context.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";
import { hasSkillSourceContract } from "../skills/agentloop-metadata.ts";
import type {
  CaveatPolicy,
  ConversationTurnResolution,
  ConversationReusableArtifact,
  EvidenceContract,
  EvidenceKind,
  OutcomeLeafRole,
  OutcomePlanShape,
  PlanProposal,
  PlanStepProposal,
  PlanningCapability,
  Planner,
  SelectedSkillRole,
  TaskSpec,
  SuccessCriterion,
} from "./contracts.ts";
import { admitPlan, bindRequiredSkillCompanions, reusableSourceEvidenceKindsForTurn } from "./admission.ts";
import { WORKSPACE_ARTIFACT_DELIVERY_FACTS, withWorkspaceArtifactDeliveryFacts } from "./artifact-delivery-contract.ts";
import { resolveCapabilityGaps, resolveSourceGroundingGap } from "./capability-resolution.ts";
import { planningCapabilitiesForSelectedSkills, planningCapabilitiesFromToolNames, planningCapabilitiesFromTools, skillSourceProviderCapabilityId } from "./step-execution-binding.ts";
import { parseRuntimeResultRef, mergeRuntimeResultBindings, runtimeResultBindingsForConversationTurn, type RuntimeResultBinding } from "../runtime/runtime-result.ts";
import { assertCanonicalDeliveryTargetInventory } from "../runtime/canonical-run-state.ts";
import { goalCriterionBasis, parseModelCriterionBasis, parseModelFactBasis } from "./criterion-basis.ts";
import { EVIDENCE_KINDS } from "./contracts.ts";
import { parseRoundScope, roundSupportTargetIds, validateRoundScope } from "./round-scope.ts";

const EVIDENCE_KIND_VALUES = [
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
  "explicit_caveats",
] as const satisfies readonly EvidenceKind[];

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

// A plan can expose independent evidence gaps (for example, source grounding
// followed by a structured schema receipt). The deployment may raise this
// bounded repair budget for complex workflows, but the Planner remains the
// authority that validates it before a model is invoked.
export const DEFAULT_MAX_PLANNING_TURNS = 4;
export const MAX_SUPPORTED_PLANNING_TURNS = 64;
const TARGET_OWNERSHIP_GUIDANCE = "requestedTargets is Runtime-owned and immutable. With roundScope=null, bind every target in the current allowed scope exactly once across leaves. An explicit delivery roundScope owns only its targetIds. An explicit prerequisite roundScope supports its targetIds without owning any delivery: use fact_acquisition leaves with targetIds: [], source evidence and a concrete completion boundary. Progressive exploration is available only when Runtime explicitly enables it: use schema agentloop.roundScope/v2, kind=exploration, supportsTargetIds with the open targets this work actually supports, purpose, completionBoundary, continuation and stopCondition; every exploration leaf has targetIds: [], no target ownership, and concrete local success criteria. Preserve all global targets as open. Do not invent IDs or rewrite target contracts.";
const REQUIRED_FACT_TARGET_GUIDANCE = "requiredFacts[].basis.targetIds records which canonical targets a fact supports, not delivery ownership. It may reference targets owned by this leaf or by downstream leaves that depend on it, directly or transitively. A prerequisite with targetIds: [] can reference downstream targets in its facts' basis; do not copy those references into the prerequisite's targetIds.";
const SUBMIT_OUTCOME_PLAN_TOOL = PLAN_DRAFT_TOOL;

type PlannerContractRetryKind = "empty" | "plain_text" | "execution_tool" | "arguments" | "source_constraint_arguments" | "native_skill_binding" | "native_transformation_boundary" | "prior_result_materialization" | "source_namespace" | "source_provider_contract" | "plan_topology" | "admission";

type MissingToolSourceDiagnostic = {
  readonly schema: "agentloop.planningDiagnostic/v1";
  readonly kind: "missing_tool_source_binding";
  readonly requiredSourceIds: readonly string[];
  readonly boundSourceIds: readonly string[];
  readonly eligibleStepIds: readonly string[];
};

interface PlannerContractRetry {
  readonly kind: PlannerContractRetryKind;
  readonly directive: string;
  readonly candidateSkillIds?: readonly string[];
}

export interface ModelPlannerOptions {
  /** Bounded number of OutcomePlan contract-repair attempts for one Run. */
  readonly maxPlanningTurns?: number;
  /** v1 is retained for existing hosts; v2 makes method selection explicit. */
  readonly draftProtocol?: "v1" | "v2";
}

const PLANNING_MAX_OUTPUT_TOKENS = 8_192;

export class ModelPlanner implements Planner {
  readonly progressivePlanning = "v1" as const;
  readonly identity = { id: "agentloop.model-planner", version: "1", kind: "model" as const };
  private readonly model: ModelAdapter;
  private readonly maxPlanningTurns: number;
  private readonly draftProtocol: "v1" | "v2";

  constructor(model: ModelAdapter, options: ModelPlannerOptions = {}) {
    this.model = model;
    this.maxPlanningTurns = planningTurnLimit(options.maxPlanningTurns);
    this.draftProtocol = options.draftProtocol ?? "v1";
  }

  async repair(task: TaskSpec, failure: InitialPlanningFailure, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<PlanProposal> {
    return this.plan({ ...task, planningCheckpoint: { schema: "agentloop.planningCheckpoint/v1", basisDigest: planningBasisDigest(task),
      revision: failure.attempt, candidate: failure.draft ?? failure.proposal, diagnostics: failure.diagnostics, feedback: failure.feedback } }, signal, emit);
  }

  async plan(task: TaskSpec, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<PlanProposal> {
    // Reopen/recovery uses the protocol pinned when the Run was understood,
    // even if the hosting Runtime has subsequently changed its configuration.
    const pinned = task.canonicalState.executionProtocol?.planningDraft;
    if (pinned !== undefined && pinned !== this.draftProtocol) return new ModelPlanner(this.model, {
      maxPlanningTurns: this.maxPlanningTurns, draftProtocol: pinned,
    }).plan(task, signal, emit);
    assertCanonicalDeliveryTargetInventory(task.canonicalState);
    const taskProfile = planningTaskProfile(task);
    await emit?.({
      type: "planning.started",
      data: {
        availableSkillCount: task.availableSkills.length,
        availableToolCount: task.availableToolNames.length,
        maxPlanningTurns: this.maxPlanningTurns,
      },
    });
    if (task.responseOnly) {
      await emit?.({
        type: "planning.turn.started",
        data: {
          turn: 1,
          loadedSkillCount: 0,
          pendingSkillCount: 0,
          hasRuntimeDirective: false,
          toolCount: task.availableToolNames.length,
          messageCount: 1,
          deterministic: true,
        },
      });
      await emit?.({
        type: "planning.turn.completed",
        data: {
          turn: 1,
          finishReason: "deterministic",
          toolCallCount: 0,
          loadSkillCallCount: 0,
          submitPlanCallCount: 0,
          loadedSkillCount: 0,
          contentLength: 0,
          deterministic: true,
        },
      });
      return withHostExecutionContexts(responseOnlyPlan(task), task);
    }
    const messages: ModelInvocation["messages"] = [
      ...(task.conversationHistory ?? []),
      { role: "user", content: canonicalUserInput(task) },
    ];
    let planningTask = task;
    let selectedSkillRoles = task.selectedSkillRoles ?? selectInitialSkillRoles(task.availableSkills, taskProfile);
    let capabilityRecoveryCount = 0;
    const attemptedContractRepairs = new Set<string>();
    let lastPlanningError: AppError | undefined;
    await emit?.({
      type: "planning.profile.created",
      data: taskProfile as unknown as Readonly<Record<string, unknown>>,
    });
    await emit?.({
      type: "planning.skills.role_selected",
      data: {
        selectedCount: selectedSkillRoles.length,
        skills: selectedSkillRoles,
      },
    });
    const plannerBaseInstructions = [
      "You are the Planner for a Plan-first Runtime. Return exactly one submit_outcome_plan call; never execute tools or declare completion.",
      USER_AUTHORITY_INSTRUCTION,
      USER_DELIVERY_SCOPE_INSTRUCTION,
    ];
    const plannerContractLines = [
      `Submit agentloop.planDraft/${this.draftProtocol}. Give each leaf a local key, objective and exact targetIds. ${this.draftProtocol === "v2" ? "Each leaf requires execution: skills with bindings, capabilities with capabilityIds, or conversation using existing inputs. Do not also submit skillBindings/requiredCapabilities." : "Bind selected methods in skillBindings and requiredCapabilities."} Omit unused optional fields. Runtime assigns durable ids, binds the canonical goal, and derives delivery checks; do not copy them. dependsOn uses local keys only.`,
      "Plan the smallest assessable user outcome or reusable prerequisite, not a workflow script. Keep acquisition, Skill actions, export, receipt checks, local QA and repair inside the producing leaf unless real reusable facts or independent outcomes require dependencies. Several files may belong to one leaf. Never add Skill-loading-only, QA-only or polish-only leaves.",
      "Use taskProfile as the default shape and obey its required planTopology. A prerequisite leaf within this Plan is ordinary dependency work: give it targetIds: [] and connect it to its consumer with dependsOn; leave roundScope unset when a delivery leaf is present. Set roundScope=prerequisite only when this Plan is a separate source-acquisition round with no delivery leaves; then give purpose, completionBoundary and continuation. Under Runtime progressive-v1, when execution needs a real observation before the final method or production chain can be decided, propose exploration only for the current open target scope. Give each targetless leaf meaningful assessable local criteria, state what the observation can decide, and preserve final requirements for a later Plan. Unknown, unauthorized or unexecutable concrete steps remain blockers; do not call them incomplete planning. Otherwise cover the allowed delivery target scope. HIL pauses work; preserve unmet deliverables after its answer.",
      TARGET_OWNERSHIP_GUIDANCE,
      REQUIRED_FACT_TARGET_GUIDANCE,
      "requiredFacts describes source-backed answers, with exact concepts, scope and time. Use user_requirement only for actual requested facts; necessary_condition must explain why the result cannot be valid without it. Artifact edits, implementation methods, examples, receipt labels and unrequested background fields are not factual answer obligations. Omit requiredFacts when none is needed. Runtime binds provenance; never supply intentId or requirement.",
      "Choose sources by coverage and freshness of every required fact. A narrower provider supplies leads, not substitute answers. Compose relevant complementary acquisition in the same leaf when possible; avoid redundant sources. If no suitable authorized source exists, keep the goal and identify the concrete missing capability for HIL; do not enumerate unrelated sources merely to prove absence.",
      `Bind actual execution Skills once in ${this.draftProtocol === "v2" ? "execution.bindings for kind=skills" : "skillBindings"} using exact catalog IDs, role and reason. Candidates and continuation Skills are hints; every explicitly required Skill needs an executing leaf. Domain workflow, source-provider and file production are distinct responsibilities and may be composed. A file request does not replace the domain method with a format builder.`,
      this.draftProtocol === "v2"
        ? "Use execution.capabilityIds only when execution.kind=capabilities. For execution.kind=skills, add optional additionalCapabilityIds only for genuine capabilities beyond the bound Skills. Skill, executor, ToolSource and source IDs are different namespaces. inputs selects only exact uploaded_source or visible_directory IDs; no sourceConstraint object is needed. Runtime derives tool source bindings; paths or incidental filenames never redefine the requested output format or grant access."
        : "requiredCapabilities uses only availableCapabilities IDs. Skill, executor, ToolSource and source IDs are different namespaces. inputs selects only exact uploaded_source or visible_directory IDs; no sourceConstraint object is needed. Runtime derives tool source bindings; paths or incidental filenames never redefine the requested output format or grant access.",
      "Choose inputs from existing Runtime catalogs: kind=result uses a published rr_* identity, uploaded_source uses sources[].id and visible_directory uses visibleDirectories[].id. A local leaf key belongs only in dependsOn: its future output is passed through dependency context after execution, so do not invent an inputs entry for it. Runtime validates readable scope and prepares inputs; a citation or path cannot authorize reading. Request missing windows through the formal reader during execution.",
      "resultRequirements describes requested properties of outputs owned by this leaf. In an explicit progressive exploration these are local criteria supporting supportsTargetIds, never final acceptance. Otherwise every scope ID must appear in this leaf's targetIds; omit resultRequirements on targetless fact_acquisition leaves and preserve their source obligations in requiredFacts. Runtime carries downstream support through requiredFacts and dependency Results. checks denotes registered observable subproperties, never proof of the whole description. Keep optional inspections nonblocking; do not invent independent audits, certificates or verification obligations from tool availability.",
      "receipts adds only mandatory evidence kinds that are not already represented by requiredFacts or Runtime delivery. The offered schema limits receipt kinds to available producers; select one only when a capability bound to this same leaf produces it. Do not submit an evidenceContract object. Conversation-only owners must not require artifact_path, artifact_non_empty, format_matches_request, artifact_acceptance, artifact_openable or workspace_artifact_write. Requested format/usability stay in the canonical target even when no specialized verifier is available.",
      "Source grounding and explicit caveats must preserve unanswered requested facts. Require strict official/full-text verification only when the user explicitly requires it. Open-ended analysis does not imply exhaustive inventories or unrequested background research. Apply research budgets only after choosing a relevant web source.",
    ];
    const representation = buildDynamicSystemPromptRepresentation({ phase: "planning", baseInstructions: plannerBaseInstructions,
      contractLines: plannerContractLines, extraLines: taskProfile.practices?.length ? [formatPracticePromptAugmentation(taskProfile.practices)] : [] });
    const systemBlocks = { content: representation.content, promptSections: representation.promptSections };
    let runtimeDirective: string | undefined;
    const basisDigest = planningBasisDigest(task);
    let rejectedDraft: { revision: number; candidate: unknown; diagnostics: readonly PlanDiagnostic[]; feedback: string } | undefined =
      task.planningCheckpoint?.basisDigest === basisDigest ? task.planningCheckpoint : undefined;
    if (task.planningCheckpoint) await emit?.({ type: "planning.draft.checkpoint", data: {
      reused: rejectedDraft !== undefined, reason: rejectedDraft ? "same_decision_basis" : "decision_basis_changed",
      revision: task.planningCheckpoint.revision, basisDigest,
    } });
    // Revalidate persisted candidates against today's parser and admission.
    // Old diagnostic edit scopes must not preserve a now-repaired dead end.
    if (rejectedDraft?.candidate !== undefined) {
      try {
        const proposal = normalizeOutcomePlanProposal(bindRequiredSkillCompanions(parseOutcomePlanProposal({ id: "checkpoint", name: PLAN_DRAFT_TOOL.name,
          arguments: rejectedDraft.candidate }, planningTask), planningTask.availableSkills), planningTask);
        assertInitialOutcomePlanShape(proposal, planningTask);
        previewPlanningProposal(proposal, planningTask);
        await emit?.({ type: "planning.outcome_plan.admitted", data: { shape: proposal.shape, leafCount: proposal.steps.length, revalidated: true } });
        return proposal;
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        rejectedDraft = { ...rejectedDraft, diagnostics: readPlanDiagnostics(error.details) ?? [], feedback: error.message };
      }
    }
    const firstTurn = rejectedDraft ? rejectedDraft.revision + 1 : 1;
    if (firstTurn > this.maxPlanningTurns) throw new AppError("PLANNING_ERROR", rejectedDraft?.feedback ?? "Planning budget exhausted", 422,
      { planningDraftBudgetExhausted: true, revision: rejectedDraft?.revision });
    for (let turn = firstTurn; turn <= this.maxPlanningTurns; turn += 1) {
      await emit?.({
        type: "planning.turn.started",
        data: {
          turn,
          loadedSkillCount: 0,
          pendingSkillCount: 0,
          hasRuntimeDirective: runtimeDirective !== undefined,
          toolCount: 1,
          repairMode: runtimeDirective === undefined ? "none" : "contract_retry",
          messageCount: messages.length,
        },
      });
      const localCorrection = rejectedDraft !== undefined && rejectedDraft.diagnostics.length > 0
        && rejectedDraft.diagnostics.every(item => item.path && item.allowedPaths.includes(item.path)) ? rejectedDraft : undefined;
      const submissionTool = localCorrection ? PLAN_FIELD_CORRECTION_TOOL : submitOutcomePlanToolForTask(planningTask, this.draftProtocol);
      const runtimeContext = localCorrection !== undefined && !localCorrection.diagnostics.some(item => item.pointer === "/leaves")
        ? planningFieldCorrectionContext(planningTask, turn, localCorrection, runtimeDirective)
        : (() => {
          const context = planningRuntimeContext(planningTask, turn, runtimeDirective, taskProfile, selectedSkillRoles);
          return {
            ...context,
            ...renderPromptBlocks([{ key: "runtime.base", content: context.content, sections: context.promptSections?.sections },
              ...(rejectedDraft === undefined ? [] : [{ key: "runtime.correction", content: JSON.stringify({
                schema: "agentloop.planDraftCorrection/v1", ...rejectedDraft,
                instruction: "Preserve the latest candidate's valid decisions while correcting this rejection. This candidate has not executed.",
              }) }])]),
          };
        })();
      const invocation: ModelInvocation = {
        runId: task.runId,
        systemPrompt: systemBlocks.content, systemPromptSections: systemBlocks.promptSections,
        phase: "planning",
        plannerRequest: true,
        runtimeContext,
        messages,
        tools: [submissionTool],
        toolChoice: { name: submissionTool.name },
        maxOutputTokens: Math.min(PLANNING_MAX_OUTPUT_TOKENS, this.model.limits.maxOutputTokens),
      };
      const response = emit === undefined
        ? withoutReasoningContent(await this.model.complete(invocation, signal))
        : await completeWithStreaming({
          model: this.model,
          invocation,
          emit,
          signal,
          base: { phase: "planning", turn },
          suppressReasoningContent: true,
        });
      let mergedCandidate: unknown;
      let correctionError: unknown;
      let effectiveResponse = response;
      if (localCorrection && response.finishReason !== "length" && response.toolCalls.length === 1 && response.toolCalls[0]?.name === PLAN_FIELD_CORRECTION_TOOL.name) {
        try {
          mergedCandidate = applyPlanFieldEdits(localCorrection.candidate, localCorrection.revision, localCorrection.diagnostics, response.toolCalls[0].arguments);
          effectiveResponse = { ...response, toolCalls: [{ ...response.toolCalls[0], name: SUBMIT_OUTCOME_PLAN_TOOL.name, arguments: mergedCandidate }] };
        } catch (error) { correctionError = error; }
      }
      const outcomePlanCalls = effectiveResponse.toolCalls.filter((call) => call.name === SUBMIT_OUTCOME_PLAN_TOOL.name);
      // A rejected edit has no effects on the saved draft. Keep its exact
      // candidate and edit scope available for another local correction.
      const candidate = mergedCandidate ?? outcomePlanCalls[0]?.arguments ?? (correctionError ? localCorrection?.candidate : undefined);
      await emit?.({ type: "planning.draft.received", data: { revision: turn, baseRevision: localCorrection?.revision,
        complete: response.finishReason !== "length", protocol: (candidate as { schema?: string } | undefined)?.schema ?? `agentloop.planDraft/${this.draftProtocol}`, basisDigest, privatePlanDraft: response.finishReason === "length" ? undefined : candidate } });
      await emit?.({
        type: "planning.turn.completed",
        data: {
          turn,
          finishReason: response.finishReason,
          toolCallCount: response.toolCalls.length,
          loadSkillCallCount: 0,
          submitOutcomePlanCallCount: outcomePlanCalls.length,
          submitPlanPatchCallCount: 0,
          loadedSkillCount: 0,
          contentLength: response.content.length,
          repairMode: runtimeDirective === undefined ? "none" : "contract_retry",
        },
      });

      let failureStage: "response" | "proposal" | "shape" | "admission" = "response";
      try {
        if (correctionError) throw correctionError;
        if (response.finishReason === "length") {
          throw planningResponseError("Planner response was truncated", turn, response);
        }
        if (response.toolCalls.length !== 1 || outcomePlanCalls.length !== 1) {
          throw planningResponseError("Planner must submit exactly one structured submit_outcome_plan call", turn, response);
        }
        failureStage = "proposal";
        if (this.draftProtocol === "v2" && (candidate as { schema?: string } | undefined)?.schema !== "agentloop.planDraft/v2") {
          throw new AppError("PLANNING_ERROR", "This request requires agentloop.planDraft/v2 with an explicit execution selection for every leaf", 422, {
            planDiagnostics: [planDiagnostic("schema", (candidate as { schema?: unknown } | undefined)?.schema, "agentloop.planDraft/v2")],
          });
        }
        let proposal = normalizeOutcomePlanProposal(
          bindRequiredSkillCompanions(parseOutcomePlanProposal(outcomePlanCalls[0], planningTask), planningTask.availableSkills),
          planningTask,
        );
        const sourceCompletion = autoCompleteRequiredToolSourceBindings(proposal, planningTask);
        proposal = sourceCompletion.proposal;
        if (sourceCompletion.sourceIds.length > 0) {
          await emit?.({ type: "planning.repair.decided", data: {
            planningTurn: turn, maxPlanningTurns: this.maxPlanningTurns,
            decision: "auto_repaired", strategy: "source_binding_auto",
            sourceIds: sourceCompletion.sourceIds, stepIds: sourceCompletion.stepIds,
          } });
        }
        failureStage = "shape";
        assertInitialOutcomePlanShape(proposal, planningTask);
        await emit?.({
          type: "planning.outcome_plan.submitted",
          data: {
            schema: proposal.schema,
            shape: proposal.shape,
            selectedSkillRoles: proposal.selectedSkillRoles ?? [],
            leafCount: proposal.steps.length,
          },
        });
        failureStage = "admission";
        previewPlanningProposal(proposal, planningTask);
        await emit?.({
          type: "planning.outcome_plan.admitted",
          data: {
            shape: proposal.shape,
            leafCount: proposal.steps.length,
          },
        });
        return proposal;
      } catch (error) {
        const planningError = error instanceof AppError && error.code === "PLANNING_ERROR"
          ? error
          : new AppError("PLANNING_ERROR", error instanceof Error ? error.message : "Invalid OutcomePlan", 422, error instanceof AppError ? error.details : undefined);
        lastPlanningError = planningError;
        const diagnostics = readPlanDiagnostics(planningError.details)
          ?? sourceGroundingDraftDiagnostics(planningError, candidate)
          ?? (correctionError ? localCorrection?.diagnostics : undefined) ?? [];
        if (response.finishReason !== "length" && candidate !== undefined) rejectedDraft = { revision: turn, candidate, diagnostics, feedback: planningError.message };
        await emit?.({ type: "planning.draft.rejected", data: { revision: turn, stage: failureStage,
          diagnostics, incomplete: response.finishReason === "length", feedback: planningError.message, basisDigest,
          ...(planningError.details?.planningDiagnostic === undefined ? {} : { planningDiagnostic: planningError.details.planningDiagnostic }),
          privatePlanDraft: response.finishReason === "length" ? undefined : candidate } });
        await emit?.({
          type: "planning.contract_failed",
          data: {
            validationError: summarizePlanningError(planningError.message),
            planningTurn: turn,
            maxPlanningTurns: this.maxPlanningTurns,
            stage: failureStage,
            errorCode: error instanceof AppError ? error.code : "INTERNAL_ERROR",
            ...(planningError.details?.planningDiagnostic === undefined ? {} : { planningDiagnostic: planningError.details.planningDiagnostic }),
          },
        });
        const sourceProviderViolations = boundSourceProviderContractViolations(planningTask, outcomePlanCalls);
        // Capability recovery is already bounded by the Planner's configured
        // turn budget. A second gap can depend on the producer added for the
        // first one, so a separate fixed retry ceiling can terminate a valid
        // repair sequence before the Planner has a chance to combine them.
        const resolution = capabilityRecoveryCount < this.maxPlanningTurns - 1
          && isCapabilityRecoveryFailure(planningError)
          && sourceProviderViolations.length === 0
          ? resolveCapabilityRecovery(planningTask, outcomePlanCalls, isSourceGroundingFailure(planningError))
          : undefined;
        if (resolution !== undefined) {
          capabilityRecoveryCount += 1;
          planningTask = resolution.task;
          selectedSkillRoles = resolution.selectedSkillRoles;
          runtimeDirective = resolution.directive;
          await emit?.({
            type: "planning.capability_gap.resolved",
            data: {
              gapCount: resolution.gapCount,
              candidateCapabilityIds: resolution.candidateCapabilityIds,
              candidateSkillIds: resolution.candidateSkillIds,
            },
          });
          await emit?.({
            type: "planning.repair.decided",
            data: {
              planningTurn: turn,
              maxPlanningTurns: this.maxPlanningTurns,
              decision: turn < this.maxPlanningTurns ? "retry" : "budget_exhausted",
              strategy: "capability_recovery",
            },
          });
          continue;
        }
        const contractRetry = diagnostics.length > 0
          ? { kind: "arguments" as const, directive: "Correct the validator-identified fields of the latest candidate. Preserve all unrelated decisions." }
          : sourceProviderViolations.length > 0
          ? { kind: "source_provider_contract" as const, directive: sourceProviderContractDirective(planningError, sourceProviderViolations) }
          : plannerContractRetryDirective(planningError, response, outcomePlanCalls, planningTask);
        // A repaired proposal can expose a different violation in the same
        // contract family. Stop repeated failures, not distinct corrections;
        // maxPlanningTurns still bounds the entire sequence.
        const repairKey = contractRetry === undefined ? undefined : JSON.stringify([contractRetry.kind, planningError.message, planCandidateProgressKey(candidate)]);
        if (contractRetry !== undefined && repairKey !== undefined && !attemptedContractRepairs.has(repairKey)) {
          attemptedContractRepairs.add(repairKey);
          runtimeDirective = contractRetry.directive;
          await emit?.({
            type: "planning.repair.decided",
            data: {
              planningTurn: turn,
              maxPlanningTurns: this.maxPlanningTurns,
              decision: turn < this.maxPlanningTurns ? "retry" : "budget_exhausted",
              strategy: contractRetry.kind,
            },
          });
          if (contractRetry.kind === "native_skill_binding") {
            await emit?.({
              type: "planning.skill_binding.repair_offered",
              data: {
                candidateSkillIds: contractRetry.candidateSkillIds ?? [],
                planningTurn: turn,
              },
            });
          }
          continue;
        }
        await emit?.({
          type: "planning.repair.decided",
          data: {
            planningTurn: turn,
            maxPlanningTurns: this.maxPlanningTurns,
            decision: contractRetry === undefined ? "no_strategy" : "repeated_failure",
            ...(contractRetry === undefined ? {} : { strategy: contractRetry.kind }),
          },
        });
        throw new AppError(planningError.code, planningError.message, planningError.status, {
          ...planningError.details,
          planningCorrectionExhausted: true,
          planningCorrectionReason: contractRetry === undefined ? "no_applicable_correction" : "repeated_candidate",
          planningTurn: turn,
        });
      }
    }
    throw new AppError(lastPlanningError?.code ?? "PLANNING_ERROR", lastPlanningError?.message ?? "Planner did not produce an OutcomePlan", 422, {
      ...lastPlanningError?.details,
      planningCorrectionExhausted: true,
      planningCorrectionReason: "turn_budget_exhausted",
      planningTurn: this.maxPlanningTurns,
    });
  }
}

function planningTurnLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_PLANNING_TURNS;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SUPPORTED_PLANNING_TURNS) {
    throw new TypeError(`maxPlanningTurns must be a positive safe integer no greater than ${MAX_SUPPORTED_PLANNING_TURNS}`);
  }
  return value;
}

/** Planner reasoning is an internal provider continuation, never user-facing output. */
function withoutReasoningContent(response: import("../runtime/contracts.ts").ModelResponse): import("../runtime/contracts.ts").ModelResponse {
  if (response.reasoningContent === undefined) return response;
  const { reasoningContent: _reasoningContent, ...withoutReasoning } = response;
  return withoutReasoning;
}

function responseOnlyPlan(task: TaskSpec): PlanProposal {
  const input = planningIntentObjective(task);
  const targetIds = Object.keys(task.canonicalState.targets);
  const hasTools = task.availableToolNames.length > 0;
  return {
    goal: input.trim().slice(0, 20_000) || "Answer the latest user message",
    schema: "agentloop.outcomePlan/v2",
    shape: "single_leaf",
    selectedSkillRoles: [],
    selectedSkillIds: [],
    steps: [{
      id: "response",
      objective: hasTools
        ? "Answer the latest user message. Use Run-authorized Tools as needed to fulfill the requested outcome, preserving input identities and caveats. A Result reference or truncated summary is not its full content. Stay within the user's requested actions, resource grants and operation policies; conversation mode does not grant additional authority."
        : "Answer the latest user message directly from the supplied context.",
      dependencies: [],
      role: "deliver",
      skillIds: [],
      requiredCapabilities: hasTools ? ["conversation_delivery", "authorized_tool_use"] : ["conversation_delivery"],
      targetIds,
      // Resource access remains the Run grant; do not turn every offered
      // directory or upload into a mandatory primary input.
      ...(task.canonicalState.intent.requiredToolSourceIds.length > 0 ? {
        sourceConstraint: { requiredToolSourceIds: task.canonicalState.intent.requiredToolSourceIds },
      } : {}),
      ...(canonicalTurnResolution(task)?.evidenceDemand !== "none" && hasTools ? {
        evidenceContract: { requiredKinds: ["source_summary" as const], caveatPolicy: "mark_unverified_facts" as const },
      } : {}),
      successCriteria: [{
        id: "answered",
        description: hasTools ? "The answer addresses the latest user request using the supplied context and any needed Tool evidence, preserving material uncertainty."
          : "A non-empty direct answer is returned.",
        source: "planner",
        verification: hasTools ? "model_judged" : "deterministic",
      }],
    }],
  };
}

function planningResponseError(
  message: string,
  turn: number,
  response: Awaited<ReturnType<ModelAdapter["complete"]>>,
): AppError {
  return new AppError("PLANNING_ERROR", message, 422, {
    planningTurn: turn,
    finishReason: response.finishReason,
    toolCallCount: response.toolCalls.length,
    toolCallNames: response.toolCalls.map((call) => call.name),
    responseContentLength: response.content.length,
    responseContentPreview: response.content.slice(0, 500),
  });
}

function shouldRetryPlannerToolContract(
  response: Awaited<ReturnType<ModelAdapter["complete"]>>,
  outcomePlanCallCount: number,
  availableToolNames: readonly string[],
): boolean {
  if (response.finishReason === "length") return false;
  if (response.toolCalls.length === 0) return false;
  if (response.toolCalls.length === 1 && outcomePlanCallCount === 1) return false;
  const availableExecutionTools = new Set(availableToolNames);
  return response.toolCalls.some((call) => availableExecutionTools.has(call.name));
}

function plannerContractRetryDirective(
  planningError: AppError,
  response: Awaited<ReturnType<ModelAdapter["complete"]>>,
  outcomePlanCalls: readonly ModelToolCall[],
  task: TaskSpec,
): PlannerContractRetry | undefined {
  if (shouldRetryPlannerEmptyResponse(response)) {
    return { kind: "empty", directive: plannerEmptyResponseDirective() };
  }
  if (shouldRetryPlannerPlainResponse(response)) {
    return { kind: "plain_text", directive: plannerPlainResponseDirective() };
  }
  if (shouldRetryPlannerToolContract(response, outcomePlanCalls.length, task.availableToolNames)) {
    return { kind: "execution_tool", directive: plannerToolContractDirective(response) };
  }
  if (isSourceConstraintArgumentFailure(planningError)) {
    return {
      kind: "source_constraint_arguments",
      directive: plannerSourceConstraintArgumentDirective(planningError, task),
    };
  }
  const missingToolSource = readMissingToolSourceDiagnostic(planningError);
  if (missingToolSource !== undefined) {
    return {
      kind: "admission",
      directive: missingToolSourceBindingDirective(missingToolSource, task),
    };
  }
  const nativeSkillBinding = nativeTransformationSkillBindingRepair(planningError, task);
  if (nativeSkillBinding !== undefined) return nativeSkillBinding;
  if (planningError.details?.planningContract === "native_transformation_boundary") {
    return { kind: "native_transformation_boundary", directive: [
      "The native artifact transformation must execute inside exactly one primary-builder leaf, even when it produces multiple files.",
      `Allowed shape values: ${JSON.stringify(nativeTransformationPlanShapes(task))}.`,
      `Current canonical target IDs: ${JSON.stringify(Object.keys(task.canonicalState.targets))}.`,
      `Rejected leaf count: ${planningError.details.leafCount}; rejected shape: ${planningError.details.shape}.`,
      "Submit one corrected OutcomePlan with exactly one produce/deliver leaf (or repair leaf in a recovery_patch) that binds the native Skill and owns all targets in the current delivery scope. Put inspection, transformation, local checks and the final explanation inside it. Do not add a fact-acquisition or delivery-notes tail leaf, and do not drop any requested output to obtain a single leaf.",
    ].join("\n") };
  }
  const priorResultMaterialization = priorResultMaterializationRepair(planningError, task);
  if (priorResultMaterialization !== undefined) return priorResultMaterialization;
  const planTopology = planTopologyRepair(planningError, planningTaskProfile(task).planTopology);
  if (planTopology !== undefined) return planTopology;
  if (isSourceConstraintNamespaceFailure(planningError)) {
    return {
      kind: "source_namespace",
      directive: plannerSourceConstraintNamespaceDirective(planningError, task),
    };
  }
  if (shouldRetryOutcomePlanArgumentsContract(planningError, response, outcomePlanCalls)) {
    return { kind: "arguments", directive: plannerOutcomePlanArgumentsDirective(outcomePlanCalls[0], planningError) };
  }
  if (shouldRetryOutcomePlanAdmissionContract(response, outcomePlanCalls)) {
    return {
      kind: "admission",
      directive: plannerOutcomePlanAdmissionDirective(
        planningError,
        planningCapabilitiesForTask(task).map((capability) => capability.id),
      ),
    };
  }
  return undefined;
}


function priorResultMaterializationRepair(
  planningError: AppError,
  task: TaskSpec,
): PlannerContractRetry | undefined {
  const result = conversationResultInput(task);
  if (
    result === undefined
    || !/bound prior Runtime Result must materialize that formal input/i.test(planningError.message)
  ) return undefined;
  return {
    kind: "prior_result_materialization",
    directive: [
      "Your previous OutcomePlan attempted to reacquire facts even though Runtime has bound a prior Runtime Result as the formal input for this artifact continuation.",
      `Validation error: ${summarizePlanningError(planningError.message)}.`,
      `Bound Result ID: ${result.result.resultId}.`,
      "Submit exactly one corrected OutcomePlan for the same goal.",
      "Use no fact_acquisition leaf and do not bind a ToolSource for this continuation. Put reading/using the bound Result, any needed workspace artifact read, required Skill work, artifact generation, and acceptance in a producer leaf.",
      "The execution Runtime exposes read_result for the bound Result. Do not claim that source facts were freshly acquired in this Run; preserve caveats from the formal input.",
      "Create a new fact-acquisition leaf only when the latest user message explicitly requests source refresh, reanalysis, or verification.",
    ].join("\n"),
  };
}

function planTopologyRepair(
  planningError: AppError,
  topology: PlanTopologyRequirement | undefined,
): PlannerContractRetry | undefined {
  if (topology === undefined || !planningError.message.startsWith("OutcomePlan violates required plan topology:")) return undefined;
  return {
    kind: "plan_topology",
    directive: [
      "Your previous submit_outcome_plan call violated a server-owned OutcomePlan topology.",
      `Validation error: ${summarizePlanningError(planningError.message)}.`,
      `Required topology: ${JSON.stringify(topology)}.`,
      "Submit exactly one corrected submit_outcome_plan call for the same goal.",
      "Preserve the required shape, every required leaf role, and every required role-to-role dependency. These are Plan structure facts; do not replace them with a domain-specific workflow, Skill, Tool, source, artifact, or prose convention.",
    ].join("\n"),
  };
}

function isSourceConstraintArgumentFailure(error: AppError): boolean {
  return /sourceConstraint\.(bindings\[\d+\]\.ids|requiredToolSourceIds|requiredUploadedSourceIds|requiredVisibleDirectoryIds)\[\d+\] must contain at least 1 characters/.test(error.message);
}

function plannerSourceConstraintArgumentDirective(planningError: AppError, task: TaskSpec): string {
  const uploadedSourceIds = (task.sources ?? []).map((source) => source.id);
  const visibleDirectoryIds = (task.visibleDirectories ?? []).map((directory) => directory.id);
  const toolSourceIds = (task.availableTools ?? [])
    .flatMap((tool) => tool.source === undefined ? [] : [tool.source.id]);
  return [
    "Your previous submit_outcome_plan call contained an invalid empty sourceConstraint ID.",
    `Validation error: ${summarizePlanningError(planningError.message)}.`,
    "Submit exactly one corrected submit_outcome_plan call for the same user goal.",
    "Never use an empty string in sourceConstraint.bindings[].ids. Omit sourceConstraint when no resource binding is needed.",
    "Use kind=tool_source only for registered ToolSource IDs, kind=uploaded_source only for uploaded source IDs, and kind=visible_directory only for visible directory IDs. Do not use Skill IDs in any sourceConstraint binding.",
    `Authorized uploaded source IDs: ${JSON.stringify([...new Set(uploadedSourceIds)].sort())}.`,
    `Authorized ToolSource IDs: ${JSON.stringify([...new Set(toolSourceIds)].sort())}.`,
    `Authorized visible directory IDs: ${JSON.stringify([...new Set(visibleDirectoryIds)].sort())}.`,
  ].join("\n");
}

function isSourceConstraintNamespaceFailure(error: AppError): boolean {
  return /sourceConstraint namespaces|mixes uploaded source IDs|mixes ToolSource IDs|uses Skill ID\(s\) in sourceConstraint/.test(error.message);
}

function plannerSourceConstraintNamespaceDirective(planningError: AppError, task: TaskSpec): string {
  const uploadedSourceIds = (task.sources ?? []).map((source) => source.id);
  const visibleDirectoryIds = (task.visibleDirectories ?? []).map((directory) => directory.id);
  const toolSourceIds = (task.availableTools ?? [])
    .flatMap((tool) => tool.source === undefined ? [] : [tool.source.id]);
  return [
    "Your previous submit_outcome_plan call was rejected because sourceConstraint IDs crossed resource namespaces.",
    `Validation error: ${summarizePlanningError(planningError.message)}.`,
    "Submit exactly one corrected submit_outcome_plan call for the same user goal.",
    "A Skill is not a ToolSource, uploaded file, or visible directory. Bind Skills through leaf.skillBindings and source-provider capabilities. In sourceConstraint.bindings, use kind=uploaded_source only for uploaded file IDs, kind=tool_source only for registered ToolSource IDs, and kind=visible_directory only for visible directory IDs.",
    "Do not copy one ID into more than one binding kind. Omit sourceConstraint when no binding is needed.",
    `Authorized uploaded source IDs: ${JSON.stringify([...new Set(uploadedSourceIds)].sort())}.`,
    `Authorized ToolSource IDs: ${JSON.stringify([...new Set(toolSourceIds)].sort())}.`,
    `Authorized visible directory IDs: ${JSON.stringify([...new Set(visibleDirectoryIds)].sort())}.`,
  ].join("\n");
}

function nativeTransformationSkillBindingRepair(
  planningError: AppError,
  task: TaskSpec,
): PlannerContractRetry | undefined {
  if (planningError.details?.planningContract !== "native_transformation_skill_binding") return undefined;
  const candidateSkillIds = nativePrimaryBuilderSkillIds(task, planningTaskProfile(task).artifactKind ?? "none");
  if (candidateSkillIds.length === 0) return undefined;
  return {
    kind: "native_skill_binding",
    candidateSkillIds,
    directive: [
      "Your previous submit_outcome_plan call was rejected by Runtime Admission.",
      `Validation error: ${summarizePlanningError(planningError.message)}.`,
      "The prior OutcomePlan attempted a native artifact transformation without binding its primary format Skill.",
      `Eligible primary-builder Skill IDs: ${JSON.stringify(candidateSkillIds)}.`,
      "Bind exactly the Skill that owns the native input format in the single producer leaf.skillBindings with role=primary_builder.",
      "Do not create a source-summary/fact-acquisition leaf, and do not copy an eligible Skill into the Plan unless that leaf executes it.",
    ].join("\n"),
  };
}

function isCapabilityRecoveryFailure(error: AppError): boolean {
  return /requires evidence that its bound capabilities cannot produce:/.test(error.message)
    || isSourceGroundingFailure(error);
}

function isSourceGroundingFailure(error: AppError): boolean {
  return /must bind a capability that produces required source-grounding evidence/.test(error.message);
}

/**
 * A bound source-provider owns its source workflow and evidence interface.
 * If a proposal asks that same leaf for an undeclared observable kind, the
 * proposal is contradictory; it is not evidence that another source must be
 * discovered.  Keeping this distinction before capability recovery prevents
 * generic kinds such as schema_summary from silently switching API, web, or
 * database provenance.
 */
function boundSourceProviderContractViolations(
  task: TaskSpec,
  outcomePlanCalls: readonly ModelToolCall[],
): readonly { readonly stepId: string; readonly skillIds: readonly string[]; readonly allowedKinds: readonly EvidenceKind[]; readonly invalidKinds: readonly EvidenceKind[] }[] {
  if (outcomePlanCalls.length !== 1) return [];
  let proposal: PlanProposal;
  try {
    proposal = normalizeOutcomePlanProposal(parseOutcomePlanProposal(outcomePlanCalls[0], task), task);
  } catch {
    return [];
  }
  const skillById = new Map(task.availableSkills.map((skill) => [skill.id, skill]));
  return proposal.steps.flatMap((step) => {
    const requiredKinds = step.evidenceContract?.requiredKinds ?? [];
    if (requiredKinds.length === 0) return [];
    const providerKindSets = step.skillIds.flatMap((skillId) => {
      const metadata = skillById.get(skillId)?.agentLoop;
      return hasSkillSourceContract(metadata)
        ? [new Set<EvidenceKind>(metadata.producesEvidenceKinds ?? [])]
        : [];
    });
    if (providerKindSets.length === 0) return [];
    const providerKinds = new Set([...providerKindSets[0] ?? []].filter((kind) =>
      providerKindSets.every((kinds) => kinds.has(kind)),
    ));
    const invalidKinds = requiredKinds.filter((kind) => runtimeProducedEvidenceKind(kind) && !providerKinds.has(kind));
    return invalidKinds.length === 0 ? [] : [{
      stepId: step.id,
      skillIds: step.skillIds.filter((skillId) => hasSkillSourceContract(skillById.get(skillId)?.agentLoop)),
      allowedKinds: [...providerKinds].sort() as EvidenceKind[],
      invalidKinds,
    }];
  });
}

function runtimeProducedEvidenceKind(kind: EvidenceKind): boolean {
  return kind !== "source_summary" && kind !== "source_urls" && kind !== "explicit_caveats" && kind !== "delivery_receipt";
}

function sourceProviderContractDirective(
  planningError: AppError,
  violations: readonly { readonly stepId: string; readonly skillIds: readonly string[]; readonly allowedKinds: readonly EvidenceKind[]; readonly invalidKinds: readonly EvidenceKind[] }[],
): string {
  return [
    "Your previous OutcomePlan assigned evidence to a source-provider leaf that the bound source Skill does not declare.",
    `Validation error: ${summarizePlanningError(planningError.message)}.`,
    "This is a leaf contract error, not a missing-source problem. Do not add another source Skill or capability to compensate.",
    "Keep source-provider evidence within that source Skill's declared interface. A requested Markdown/file output belongs only on the dependent produce leaf through artifact evidence; it does not require a structured-extraction receipt from the source leaf.",
    `Violations: ${JSON.stringify(violations)}.`,
    "Submit exactly one corrected submit_outcome_plan call for the same goal.",
  ].join("\n");
}

function resolveCapabilityRecovery(
  task: TaskSpec,
  outcomePlanCalls: readonly ModelToolCall[],
  sourceGroundingRequired: boolean,
): {
  readonly task: TaskSpec;
  readonly selectedSkillRoles: readonly SelectedSkillRole[];
  readonly directive: string;
  readonly gapCount: number;
  readonly candidateCapabilityIds: readonly string[];
  readonly candidateSkillIds: readonly string[];
} | undefined {
  if (task.capabilityRecovery === undefined || outcomePlanCalls.length !== 1) return undefined;
  let proposal: PlanProposal;
  try {
    proposal = normalizeOutcomePlanProposal(parseOutcomePlanProposal(outcomePlanCalls[0], task), task);
  } catch {
    return undefined;
  }
  const currentCapabilities = planningCapabilitiesForTask(task);
  const evidenceGaps = resolveCapabilityGaps({
    proposal,
    currentSkills: task.availableSkills,
    currentCapabilities,
    catalog: task.capabilityRecovery,
  });
  const turnResolution = canonicalTurnResolution(task);
  const sourceGroundingGap = sourceGroundingRequired && turnResolution?.evidenceDemand !== undefined
    && turnResolution.evidenceDemand !== "none"
    ? resolveSourceGroundingGap({
      catalog: task.capabilityRecovery,
      evidenceDemand: turnResolution.evidenceDemand,
      proposal,
      currentSkills: task.availableSkills,
      currentCapabilities,
    })
    : undefined;
  const gaps = [...evidenceGaps, ...(sourceGroundingGap === undefined ? [] : [sourceGroundingGap])];
  if (gaps.length === 0 || gaps.some((gap) => gap.candidates.length === 0)) return undefined;
  const candidateCapabilityIds = [...new Set(gaps.flatMap((gap) => gap.candidates.map((candidate) => candidate.capabilityId)))].sort();
  const candidateSkillIds = [...new Set(gaps.flatMap((gap) => gap.candidates.flatMap((candidate) => candidate.requiredSkillIds)))].sort();
  const recoverySkills = task.capabilityRecovery.availableSkills.filter((skill) => candidateSkillIds.includes(skill.id));
  const availableSkills = uniqueSkills([...task.availableSkills, ...recoverySkills]);
  const existingCapabilityIds = new Set(currentCapabilities.map((capability) => capability.id));
  const availableCapabilities = [
    ...currentCapabilities,
    ...task.capabilityRecovery.availableCapabilities.filter((capability) =>
      candidateCapabilityIds.includes(capability.id) && !existingCapabilityIds.has(capability.id)),
  ];
  const selectedSkillRoles = uniqueSkillRoles([
    ...(task.selectedSkillRoles ?? selectInitialSkillRoles(task.availableSkills, planningTaskProfile(task))),
    ...recoverySkills.flatMap((skill) => skill.agentLoop?.roles.includes("source_provider") === true ? [{
      skillId: skill.id,
      role: "source_provider" as const,
      reason: "Candidate evidence producer discovered from the authorized capability catalog.",
    }] : []),
  ]);
  return {
    task: { ...task, availableSkills, availableCapabilities },
    selectedSkillRoles,
    directive: capabilityRecoveryDirective(gaps, proposal, currentCapabilities),
    gapCount: gaps.length,
    candidateCapabilityIds,
    candidateSkillIds,
  };
}

function capabilityRecoveryDirective(
  gaps: ReturnType<typeof resolveCapabilityGaps>,
  proposal: PlanProposal,
  capabilities: readonly PlanningCapability[],
): string {
  const capabilityById = new Map(capabilities.map((capability) => [capability.id, capability]));
  const repairSteps = gaps.map((gap) => {
    const step = proposal.steps.find((candidate) => candidate.id === gap.stepId);
    const requiredKinds = step?.evidenceContract?.requiredKinds ?? [];
    const preserveCapabilityIds = (step?.requiredCapabilities ?? []).filter((capabilityId) => {
      const produced = capabilityById.get(capabilityId)?.produces ?? [];
      return produced.some((kind) => requiredKinds.includes(kind));
    });
    return {
      stepId: gap.stepId,
      missingEvidenceKinds: gap.missingEvidenceKinds,
      // These are additions for the named missing kinds. They are not a
      // replacement for a producer that already satisfies another hard kind.
      preserveCapabilityIds,
      candidateAdditions: gap.candidates,
    };
  });
  return [
    "Runtime Admission found that the previous plan required evidence its bound capabilities could not produce.",
    "The authorized capability catalog has now been expanded only with the eligible evidence-producer candidates below.",
    "Revise the OutcomePlan for the same goal. For every repair step, retain every preserveCapabilityId and add an eligible candidateAddition that produces each missing evidence kind. Candidate additions are additive, never substitutes for an already-bound producer of a different required kind.",
    "If the candidate consumes a durable workspace result while the current leaf acquires an external source, split those evidence boundaries and make the consuming leaf depend on the source leaf. Do not invent capabilities, add permissions, install tools, or keep an evidence requirement on a leaf that does not produce it.",
    `Capability repair steps: ${JSON.stringify(repairSteps)}.`,
  ].join("\n");
}

function uniqueSkills(skills: readonly TaskSpec["availableSkills"][number][]): TaskSpec["availableSkills"] {
  return [...new Map(skills.map((skill) => [skill.id, skill])).values()];
}

function uniqueSkillRoles(roles: readonly SelectedSkillRole[]): readonly SelectedSkillRole[] {
  return [...new Map(roles.map((role) => [role.skillId, role])).values()];
}

function shouldRetryPlannerEmptyResponse(
  response: Awaited<ReturnType<ModelAdapter["complete"]>>,
): boolean {
  return response.finishReason !== "length"
    && response.toolCalls.length === 0
    && response.content.trim().length === 0;
}

function shouldRetryPlannerPlainResponse(
  response: Awaited<ReturnType<ModelAdapter["complete"]>>,
): boolean {
  return response.finishReason !== "length"
    && response.toolCalls.length === 0
    && response.content.trim().length > 0;
}

function plannerPlainResponseDirective(): string {
  return [
    "Your previous planning response returned ordinary assistant text instead of the required structured plan.",
    "Treat the latest user message as the active planning goal, not as a request to report completed work.",
    "Submit exactly one submit_outcome_plan call for that goal.",
    "Do not execute work, call other tools, or declare completion during planning.",
  ].join("\n");
}

function shouldRetryOutcomePlanArgumentsContract(
  planningError: AppError,
  response: Awaited<ReturnType<ModelAdapter["complete"]>>,
  outcomePlanCalls: readonly ModelToolCall[],
): boolean {
  if (response.finishReason === "length") return false;
  if (response.toolCalls.length !== 1 || outcomePlanCalls.length !== 1) return false;
  return planningError.details?.validationBoundary === "outcome_plan_arguments";
}

function shouldRetryOutcomePlanAdmissionContract(
  response: Awaited<ReturnType<ModelAdapter["complete"]>>,
  outcomePlanCalls: readonly ModelToolCall[],
): boolean {
  if (response.finishReason === "length") return false;
  return response.toolCalls.length === 1 && outcomePlanCalls.length === 1 && isJsonObject(outcomePlanCalls[0].arguments);
}

function plannerEmptyResponseDirective(): string {
  return [
    "Your previous planning response was empty.",
    "Submit exactly one submit_outcome_plan call for the same user goal.",
    "Do not execute work, call other tools, or declare completion during planning.",
  ].join("\n");
}

function plannerToolContractDirective(response: Awaited<ReturnType<ModelAdapter["complete"]>>): string {
  const attemptedTools = [...new Set(response.toolCalls.map((call) => call.name))]
    .sort()
    .join(", ");
  return [
    "Your previous planning response attempted tool calls that are not callable in the planning phase.",
    `Attempted tools: ${attemptedTools || "none"}.`,
    "Do not inspect files, read artifacts, run commands, load Skills, or execute any work during planning.",
    "Submit exactly one submit_outcome_plan call. Put only authorized execution capability IDs from planning_context.availableCapabilities[].id in each leaf's requiredCapabilities.",
    "For a user-reported defect in a prior artifact, plan a repair leaf that locates the prior artifact, verifies the defect, regenerates or edits the artifact, and records artifact_acceptance evidence.",
  ].join("\n");
}

function plannerOutcomePlanAdmissionDirective(
  planningError: AppError,
  allowedCapabilityIds: readonly string[],
): string {
  return [
    "Your previous submit_outcome_plan call was rejected by Runtime Admission.",
    `Validation error: ${summarizePlanningError(planningError.message)}.`,
    "Submit exactly one corrected submit_outcome_plan call for the same user goal.",
    "Do not execute work, call execution tools, load Skills, or declare completion during planning.",
    "Treat operation profiles, execution capabilities, evidence kinds, Skills, Tools, and ToolSources as separate namespaces. requiredCapabilities may contain only IDs from the execution capability catalog.",
    `Authorized execution capability IDs: ${JSON.stringify([...new Set(allowedCapabilityIds)].sort())}.`,
    "A Skill's role describes its responsibility, not whether it may be selected initially. Every selected Skill, including support or qa, must be bound to and executed by a concrete leaf.",
    "Skill bindings may contain only IDs in the available_skills catalog. Capability selections may contain only availableCapabilities IDs. Follow the versioned schema advertised by this request; never mix Skill, capability, Tool, ToolSource or evidence-kind namespaces.",
    "planning_context.candidateSkillRoles are relevance suggestions, not preselected dependencies. Select only what each concrete leaf executes. Output format alone is not a user-mandated Skill identity.",
    "Every selected primary_builder Skill must be bound to at least one concrete leaf that uses it.",
    "Every dependsOn entry must name a local leaf key present in the current submit_outcome_plan.leaves array. Do not reference local keys from earlier rejected attempts.",
    TARGET_OWNERSHIP_GUIDANCE,
    REQUIRED_FACT_TARGET_GUIDANCE,
    "Every requiredFact must retain id, description, evidenceKinds, and basis when correcting the plan. Do not submit basis.intentId or basis.requirement: Runtime binds them from canonicalRunState.intent. Resolver userConstraints, Plan paraphrases, and Skill instructions are not provenance. Explain any necessary preservation condition in basis.rationale using kind necessary_condition.",
    "A terminal leaf that only proposes options or waits for Human-in-the-Loop cannot satisfy a requested artifact. Keep the artifact-producing obligation in the same resumed leaf or add a dependent production leaf with observable artifact evidence.",
    "If a Skill is only a style/reference fallback and is not needed for execution, do not bind it as an execution dependency.",
    "Keep QA, verification, readback, and local acceptance inside the producing leaf unless TaskProfile.planShape is recovery_patch.",
  ].join("\n");
}

function plannerOutcomePlanArgumentsDirective(call: ModelToolCall, planningError: AppError): string {
  if (isJsonObject(call.arguments)) {
    return [
      "Your previous submit_outcome_plan call violated the tool's argument schema before Runtime Admission.",
      `Validation error: ${summarizePlanningError(planningError.message)}.`,
      "Submit exactly one corrected submit_outcome_plan call for the same user goal, preserving all required fields in the tool schema.",
      "Each requiredFacts item must include id, description, evidenceKinds (a non-empty array of allowed evidence kinds), and basis (kind, targetIds, rationale). intentId and requirement are omitted because Runtime binds them. Do not remove sibling fields when repairing basis.",
      TARGET_OWNERSHIP_GUIDANCE,
      REQUIRED_FACT_TARGET_GUIDANCE,
      "Use requiredFacts: [] only when the request contains no concrete source-backed factual answers; requested artifact properties remain covered by requested_goal acceptance. Do not remove genuine requested facts to bypass validation.",
      "Do not execute work, call execution tools, load Skills, or declare completion during planning.",
    ].join("\n");
  }
  return [
    "Your previous submit_outcome_plan tool call was rejected because its arguments were not a JSON object.",
    `Validation error: ${summarizePlanningError(planningError.message)}.`,
    `Observed argument type: ${plannerArgumentType(call.arguments)}.`,
    "Call submit_outcome_plan again with arguments as a structured object, not as a JSON string or prose.",
    "Do not embed raw double quotes inside string fields; escape quotation marks or omit them.",
    "Use the versioned draft schema advertised by this request's tool, with local key, objective and targetIds. Complete its explicit method selection. Runtime derives the canonical goal and durable Step identities.",
  ].join("\n");
}

function plannerArgumentType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function planningTaskIntent(task: TaskSpec) {
  return canonicalTaskUnderstanding(task).intent;
}

function canonicalTaskUnderstanding(task: TaskSpec) {
  return task.canonicalState.intent.understanding;
}

function canonicalUserInput(task: TaskSpec): string {
  return task.canonicalState.intent.userInput;
}

function canonicalTurnResolution(task: TaskSpec): ConversationTurnResolution | undefined {
  return task.canonicalState.intent.turnResolution;
}

function canonicalRequiredToolSourceIds(task: TaskSpec): readonly string[] {
  return task.canonicalState.intent.requiredToolSourceIds;
}

function planningTaskProfile(task: TaskSpec): TaskProfile {
  const taskIntent = planningTaskIntent(task);
  const priorArtifactTransformation = conversationArtifactTransformationTarget(task) !== undefined;
  const operationProfiles = relevantOperationProfiles(task);
  const operationProfileIds = new Set(operationProfiles.map((profile) => profile.id));
  const artifactKind = taskIntent.artifactKind;
  const uploadedArtifactTransformation = isUploadedArtifactTransformationTask(task, taskIntent);
  const sourceNeed = taskIntent.sourceNeed === "none"
    && (task.sources?.length ?? 0) > 0
    && task.responseOnly !== true
    && !uploadedArtifactTransformation
    && !priorArtifactTransformation
    ? "source_grounded"
    : taskIntent.sourceNeed;
  const recovery = task.conversationWorkingSet?.failedBoundaries.length
    || task.conversationWorkingSet?.activeGoal?.unfinished === true;
  const dataAnalysisSourceTask = !priorArtifactTransformation
    && operationProfileIds.has("data_analysis")
    && (
      taskHasVisibleDataSource(task)
      || taskHasUploadedDataSource(task)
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

function taskHasUploadedDataSource(task: TaskSpec): boolean {
  return (task.sources ?? []).some((source) =>
    /(?:csv|tsv|xls|xlsx|xlsm|spreadsheet|sheet|table|json|ndjson|parquet)/iu.test([
      source.originalName,
      source.mimeType,
      source.extension,
    ].join(" "))
  );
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
  if (taskIntent.artifactAction !== "modify" && taskIntent.artifactAction !== "transform") return false;
  const objective = planningIntentObjective(task);
  const genericArtifactReference = taskIntent.artifactAction === "transform"
    || referencesProvidedArtifact(objective);
  const normalizedObjective = objective.toLowerCase();
  return (task.sources ?? []).some((source) =>
    source.status === "ready"
    && (
      genericArtifactReference
      || (source.originalName.trim().length > 0 && normalizedObjective.includes(source.originalName.toLowerCase()))
    )
  );
}

/**
 * Prior accepted artifacts already live in the conversation workspace. Unlike
 * uploads, they do not need source materialization, but their identity must
 * be resolved by Runtime before Planner treats the request as a native edit.
 */
function conversationArtifactTransformationTarget(task: TaskSpec): ConversationReusableArtifact | undefined {
  const turnResolution = canonicalTurnResolution(task);
  const target = turnResolution?.targetArtifact;
  if (target === undefined || turnResolution?.evidenceDemand !== "none") return undefined;
  return task.conversationWorkingSet?.reusableArtifacts.find((artifact) =>
    artifact.reusable && artifact.runId === target.runId && artifact.path === target.path,
  );
}

function conversationArtifactKind(artifact: ConversationReusableArtifact): NonNullable<TaskProfile["artifactKind"]> {
  const signal = `${artifact.path} ${artifact.name} ${artifact.mimeType}`.toLowerCase();
  if (/(?:\.pptx?\b|powerpoint|presentationml)/u.test(signal)) return "presentation";
  if (/(?:\.xlsx?\b|\.xlsm\b|spreadsheetml|\bexcel\b|\.csv\b)/u.test(signal)) return "spreadsheet";
  if (/(?:\.html?\b|text\/html)/u.test(signal)) return "html";
  if (/(?:\.png\b|\.jpe?g\b|\.webp\b|\.gif\b|\.svg\b|image\/)/u.test(signal)) return "image";
  if (/(?:\.js\b|\.ts\b|\.py\b|\.json\b|\.yaml?\b|text\/x-)/u.test(signal)) return "code";
  return "document";
}

function referencesProvidedArtifact(value: string): boolean {
  return /(?:\b(?:this|that|the|attached|uploaded|provided|source|original|existing|current)\s+(?:file|artifact|document|presentation|slides?|deck|spreadsheet|workbook|image)\b|(?:这(?:份|个|张)|该(?:份|个|张)?|上传的|提供的|原始|原有|现有|当前).{0,16}(?:文件|文档|报告|演示文稿|幻灯片|课件|pptx?|表格|工作簿|xlsx?|图片|图像|海报))/iu.test(value);
}

function nativePrimaryBuilderSkillIds(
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

function planningIntentObjective(task: TaskSpec): string {
  const turnResolution = canonicalTurnResolution(task);
  const userInput = canonicalUserInput(task);
  const effectiveGoal = turnResolution?.effectiveGoal ?? userInput;
  // Every resolved effectiveGoal is self-contained. Appending the prior active
  // goal to a resolved new_goal would reintroduce exactly the cross-turn
  // semantic contamination the Resolver boundary is meant to remove.
  const inheritsActiveGoal = turnResolution === undefined;
  const requirements = turnResolution?.requirements ?? [];
  const explicitRequirements = requirements.filter(item => item.basis === "explicit");
  const inferredRequirements = requirements.filter(item => item.basis === "inferred");
  const base = [...new Set([
    effectiveGoal,
    ...(turnResolution?.userConstraints ?? []),
    userInput,
    inheritsActiveGoal ? task.conversationWorkingSet?.activeGoal?.goal ?? "" : "",
    inheritsActiveGoal ? task.conversationWorkingSet?.resumeSuggestion ?? "" : "",
  ].map((value) => value.trim()).filter((value) => value.length > 0))];
  return [
    ...base,
    ...(explicitRequirements.length === 0 ? [] : [`Explicit user requirements (blocking):\n${explicitRequirements.map(item => `- [${item.kind}] ${item.statement}`).join("\n")}`]),
    ...(inferredRequirements.length === 0 ? [] : [`Inferred interpretation (advisory only):\n${inferredRequirements.map(item => `- [${item.kind}] ${item.statement}`).join("\n")}`]),
  ].join("\n");
}

function selectInitialSkillRoles(
  skills: readonly TaskSpec["availableSkills"][number][],
  taskProfile: TaskProfile,
): SelectedSkillRole[] {
  if (skills.length === 0) return [];
  return skills.map((skill) => ({
    skillId: skill.id,
    role: taskProfile.artifactKind === "none" && taskProfile.sourceNeed !== "none"
      ? "source_provider"
      : "primary_builder",
    reason: "Selected by deterministic first-round relevance filtering for the current TaskProfile.",
  }));
}

function planningFieldCorrectionContext(
  task: TaskSpec,
  turn: number,
  rejectedDraft: { readonly revision: number; readonly candidate: unknown; readonly diagnostics: readonly PlanDiagnostic[]; readonly feedback: string },
  runtimeDirective: string | undefined,
): RuntimeContextSnapshot {
  const fields = new Set(rejectedDraft.diagnostics.flatMap(item => item.pointer.split("/").slice(1)
    .map(part => part.replaceAll("~1", "/").replaceAll("~0", "~"))));
  const corrects = (...names: readonly string[]) => names.some(name => fields.has(name));
  const options: Record<string, unknown> = {};
  if (corrects("targetIds", "roundScope", "resultRequirements", "requiredFacts")) {
    options.targets = Object.values(task.canonicalState.targets).map(target => ({
      id: target.targetId, purpose: target.purpose, surface: target.surface, kind: target.kind,
      ...(target.format === undefined ? {} : { format: target.format }),
    }));
  }
  if (corrects("skillBindings", "bindings", "skillId", "execution")) {
    options.availableSkills = task.availableSkills.map(skill => ({ id: skill.id, name: skill.name, description: skill.description }));
  }
  if (corrects("requiredCapabilities", "additionalCapabilityIds", "capabilityIds", "execution", "receipts", "evidenceKinds", "requiredFacts")) {
    options.availableCapabilities = planningCapabilitiesForTask(task).map(capability => ({
      id: capability.id, ...(capability.label === undefined ? {} : { label: capability.label }), produces: capability.produces,
    }));
  }
  if (corrects("inputs", "sourceConstraint", "inputResultRefs")) {
    options.inputs = {
      uploadedSources: (task.sources ?? []).map(source => ({ id: source.id, name: source.originalName })),
      visibleDirectories: (task.visibleDirectories ?? []).map(directory => ({ id: directory.id, name: directory.name })),
      resultBindings: runtimeResultBindingsForPlanningTask(task),
    };
  }
  if (corrects("receipts", "evidenceKinds")) {
    options.producibleEvidenceKinds = [...new Set(planningCapabilitiesForTask(task).flatMap(capability => capability.produces))];
  }
  const correctionInputs = assembleStageContext({ scope: { ...canonicalRunStateRef(task.canonicalState), phase: "planning_correction" },
    required: [
      { key: "userAuthority", sourceId: "planning:user-authority", role: "goal", value: planningUserAuthority(task) },
      { key: "candidate", sourceId: "planning:current-candidate", role: "candidate", value: rejectedDraft.candidate },
      { key: "diagnostics", sourceId: "planning:current-diagnostics", role: "unresolved", value: rejectedDraft.diagnostics },
    ], supporting: {
    schema: "agentloop.planDraftCorrection/v1",
    revision: rejectedDraft.revision,
    feedback: rejectedDraft.feedback,
    ...(Object.keys(options).length === 0 ? {} : { currentChoices: options }),
    ...(runtimeDirective === undefined ? {} : { runtimeDirective }),
    instruction: "Submit only allowed field edits for expectedRevision. All other decisions remain exact. This candidate has not executed.",
  } });
  const block = correctionInputs.view;
  const encodedCorrection = encodeSelectedContext(block, correctionInputs.primaryKeys, USER_AUTHORITY_COPIES);
  const blocks = renderPromptBlocks([
    { key: "runtime.base", content: "Correct only the diagnosed fields of the unexecuted draft below. Runtime retains and revalidates all other decisions." },
    { key: "runtime.correction", content: JSON.stringify(encodedCorrection.view), contextNeeds: correctionInputs.needs, contextSources: [
      ...correctionInputs.sources,
      contextValueSource("planning:unexecuted-correction", block, { runId: task.runId }),
    ] },
  ]);
  return {
    id: `${task.runId}:planning:${turn}`,
    phase: "planning",
    ...(turn <= 1 ? {} : { supersedesId: `${task.runId}:planning:${turn - 1}` }),
    content: blocks.content,
    promptSections: blocks.promptSections,
  };
}

function planningRuntimeContext(
  task: TaskSpec,
  turn: number,
  runtimeDirective: string | undefined,
  taskProfile: TaskProfile = buildTaskProfile({
    phase: "planning",
    intent: task.responseOnly === true ? "reply" : "execute",
    operations: relevantOperationProfiles(task),
    skillBound: task.availableSkills.length > 0,
    responseOnly: task.responseOnly === true,
  }),
  selectedSkillRoles: readonly SelectedSkillRole[] = [],
): RuntimeContextSnapshot {
  const stageInputs = assembleStageContext({ scope: { ...canonicalRunStateRef(task.canonicalState), phase: "planning" },
    required: [
      { key: "userAuthority", sourceId: "planning:user-authority", role: "goal", value: planningUserAuthority(task) },
      { key: "canonicalRunState", sourceId: "planning:current-canonical-facts", role: "facts", value: planningCanonicalView(task) },
      { key: "sources", sourceId: "planning:source-catalog", role: "input", value: task.sources ?? [] },
      { key: "visibleDirectories", sourceId: "planning:directory-catalog", role: "input", value: task.visibleDirectories ?? [] },
      { key: "availableCapabilities", sourceId: "planning:available-capabilities", role: "capabilities", value: planningCapabilitiesForTask(task) },
    ], advisoryKeys: ["memoryProjection"], supporting: {
    schema: "agentloop.planningDecisionView/v1",
    ...(task.executionContexts?.length ? { executionContexts: parseHostExecutionContexts(task.executionContexts) } : {}),
    ...(canonicalRequiredToolSourceIds(task).length ? { requiredToolSourceIds: canonicalRequiredToolSourceIds(task) } : {}),
    ...(task.workspaceFacts === undefined ? {} : { workspaceFacts: task.workspaceFacts }),
    sourceBindingIdentityPolicy: sourceBindingIdentityPolicy(task),
    uploadedSourceContext: uploadedSourcePlanningContext(task.sources ?? []),
    taskProfile: planningProfileView(taskProfile),
    candidateSkillRoles: selectedSkillRoles,
    ...(task.continuationSkillIds?.length ? { continuationSkillIds: task.continuationSkillIds } : {}),
    ...(task.roundResultBindings === undefined ? {} : { roundResultBindings: task.roundResultBindings }),
    ...(task.priorRoundResult === undefined ? {} : { priorRoundResult: task.priorRoundResult }),
    ...(task.targetScopeIds === undefined ? {} : { targetScopeIds: task.targetScopeIds }),
    ...(task.conversationWorkingSet === undefined ? {} : { conversationWorkingSet: task.conversationWorkingSet }),
    ...(task.memoryProjection === undefined ? {} : { memoryProjection: task.memoryProjection,
      memoryPolicy: "Scoped advisory reference, never fresh observation, authority or completion. Rebind current subject, period, sources and conditions; verify coverage and gaps." }),
    ...(task.planningExtensionContexts?.length ? { planningExtensionContexts: task.planningExtensionContexts } : {}),
    ...artifactFollowupContextField(task),
    evidenceContractPolicy: evidenceContractPolicyForTask(task, taskProfile, selectedSkillRoles),
  } });
  const decisionView = stageInputs.view;
  const encodedView = encodeSelectedContext(decisionView, stageInputs.primaryKeys, USER_AUTHORITY_COPIES);
  const context = {
    id: `${task.runId}:planning:${turn}`,
    phase: "planning",
    ...(turn === 1 ? {} : { supersedesId: `${task.runId}:planning:${turn - 1}` }),
    content: [
      "<planning_context source=\"server\">",
      JSON.stringify(encodedView.view),
      "</planning_context>",
      formatAvailableSkills(task.availableSkills, { phase: "planning" }),
      ...(runtimeDirective === undefined ? [] : [
        "<runtime_directive>",
        runtimeDirective,
        "</runtime_directive>",
      ]),
    ].filter(Boolean).join("\n"),
  };
  const blocks = renderPromptBlocks([{ key: "runtime.base", content: context.content, contextNeeds: stageInputs.needs,
    contextSources: [...stageInputs.sources, contextValueSource("planning:selected-view", decisionView, { runId: task.runId }),
      canonicalContextSource(canonicalRunStateRef(task.canonicalState), "planning_current_facts")] }]);
  return { ...context, phase: "planning", content: blocks.content, promptSections: blocks.promptSections };
}


function submitOutcomePlanToolForTask(task: TaskSpec, protocol: "v1" | "v2"): ModelInvocation["tools"][number] {
  const tool = protocol === "v2" ? PLAN_DRAFT_V2_TOOL : PLAN_DRAFT_TOOL;
  const inputSchema = structuredClone(tool.inputSchema) as Record<string, any>;
  const leafProperties = inputSchema.properties?.leaves?.items?.properties;
  const receipts = leafProperties?.receipts;
  if (receipts !== undefined) {
    const produced = new Set(planningCapabilitiesForTask(task).flatMap(capability => capability.produces));
    const producibleKinds = (receipts.items.enum as EvidenceKind[]).filter(kind => produced.has(kind));
    if (producibleKinds.length === 0) receipts.maxItems = 0;
    else receipts.items.enum = producibleKinds;
  }
  return { ...tool, inputSchema };
}


function planningCapabilitiesForTask(task: TaskSpec): readonly PlanningCapability[] {
  return task.availableCapabilities
    ?? (task.availableTools === undefined
      ? planningCapabilitiesFromToolNames(task.availableToolNames, task.sources)
      : planningCapabilitiesFromTools(task.availableTools, task.sources));
}

function evidenceContractPolicyForTask(
  task: TaskSpec,
  taskProfile: TaskProfile,
  selectedSkillRoles: readonly SelectedSkillRole[],
): Record<string, unknown> {
  const taskEvidencePolicy = taskEvidencePolicyForTaskUnderstanding(canonicalTaskUnderstanding(task), task.sources);
  const capabilities = planningCapabilitiesForTask(task);
  const sourceBoundCapabilities = capabilitiesForSelectedSourceProviders(task, capabilities, selectedSkillRoles);
  const producibleSourceKinds = new Set(sourceBoundCapabilities.flatMap((capability) => capability.produces));
  const sourceKinds = (["source_summary", "source_urls", "schema_summary", "record_counts", "structured_extraction_artifact", "explicit_caveats"] as const)
    .filter((kind) => producibleSourceKinds.has(kind));
  const strictSourceKinds = sourceKinds.includes("source_summary")
    ? ([
        "source_summary",
        ...(sourceKinds.includes("source_urls") ? ["source_urls" as const] : []),
        ...(sourceKinds.includes("explicit_caveats") ? ["explicit_caveats" as const] : []),
      ] as const)
    : sourceKinds.filter((kind) => kind !== "explicit_caveats").slice(0, 1);
  const progressiveSourceKinds = sourceKinds.includes("source_urls")
    ? (["source_urls", ...(sourceKinds.includes("explicit_caveats") ? ["explicit_caveats" as const] : [])] as const)
    : strictSourceKinds;
  const requiredSourceKinds = taskProfile.sourceNeed === "lookup_lite"
    ? progressiveSourceKinds
    : strictSourceKinds;
  if (taskProfile.deliverySurface === "conversation" && taskProfile.artifactKind === "none") {
    const requiresSourceEvidence = taskProfile.sourceNeed !== undefined && taskProfile.sourceNeed !== "none";
    return {
      schema: "agentloop.evidenceContractPolicy/v1",
      principle: "Evidence contracts follow the semantic delivery surface. Source evidence, final conversation delivery, and workspace artifact delivery are separate evidence families.",
      finalDeliverySurface: "conversation",
      sourceFactAcquisition: {
        useWhen: "the task has a source-grounded request or concrete source input",
        availableEvidenceKinds: sourceKinds,
        recommendedRequiredKinds: requiredSourceKinds,
        ...(requiresSourceEvidence ? { requiredKinds: requiredSourceKinds } : {}),
        taskEvidencePolicy,
        note: "A provider's available receipt kinds are not all completion gates. Require only kinds justified by the task semantics and produced by the source-provider bound to this acquisition leaf. Do not infer structured extraction from a later conversation or file deliverable.",
      },
      finalProduceOrDeliverLeaf: {
        defaultRequiredKinds: [],
        forbiddenKinds: ["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"],
        note: "For conversation-only answers, Runtime retains delivery events automatically; require evidence only for source provenance, high-risk facts, or external side effects.",
      },
    };
  }
  if (taskProfile.deliverySurface === "workspace_artifact" && taskProfile.artifactKind !== undefined && taskProfile.artifactKind !== "none") {
    return {
      schema: "agentloop.evidenceContractPolicy/v1",
      principle: "Evidence contracts follow the semantic delivery surface. Source evidence, final conversation delivery, and workspace artifact delivery are separate evidence families.",
      finalDeliverySurface: "workspace_artifact",
      sourceFactAcquisition: {
        useWhen: "the requested artifact depends on source-grounded facts or concrete source input",
        availableEvidenceKinds: sourceKinds,
        recommendedRequiredKinds: requiredSourceKinds,
        taskEvidencePolicy,
        note: "A provider's available receipt kinds are not all completion gates. The acquisition leaf requires only task-justified evidence from its bound source-provider interface. A Markdown/document output belongs to the dependent produce leaf and does not upgrade source evidence requirements.",
      },
      finalProduceOrDeliverLeaf: {
        requiredKinds: WORKSPACE_ARTIFACT_DELIVERY_FACTS,
        note: "Require real, non-empty files bound to the owned canonical targets. Requested format/content remain part of the original goal. Preserve explicitly declared task/Skill checks, but do not add acceptance, format-check or openability criteria merely because a verifier exists. The unified current-version evidence entrypoint remains a Runtime delivery mechanism, not an extra user requirement.",
      },
    };
  }
  return {
    schema: "agentloop.evidenceContractPolicy/v1",
    principle: "Use the smallest evidence contract that matches the task semantics; do not add artifact evidence unless the user requested a workspace artifact.",
    taskEvidencePolicy,
    finalProduceOrDeliverLeaf: {
      defaultRequiredKinds: [],
    },
  };
}

/**
 * Evidence-policy recommendations must describe the concrete inputs in this
 * Run.  In particular, an upload must not inherit evidence kinds from a
 * workspace reader whose only valid input is an artifact from an earlier
 * operation.  Admission remains the authoritative fail-closed check.
 */
function capabilitiesForSelectedSourceProviders(
  task: TaskSpec,
  capabilities: readonly PlanningCapability[],
  selectedSkillRoles: readonly SelectedSkillRole[],
): readonly PlanningCapability[] {
  const selectedSourceSkillIds = new Set(selectedSkillRoles
    .map((role) => role.skillId));
  const selectedSourceCapabilities = task.availableSkills
    .filter((skill) => selectedSourceSkillIds.has(skill.id) && hasSkillSourceContract(skill.agentLoop))
    .flatMap((skill) => skill.agentLoop!.sourceKinds.map((sourceKind) => skillSourceProviderCapabilityId(skill.id, sourceKind)));
  if (selectedSourceCapabilities.length > 0) {
    const selectedIds = new Set(selectedSourceCapabilities);
    return capabilities.filter((capability) => selectedIds.has(capability.id));
  }
  const sourceKinds = new Set<PlanningCapability["sourceKinds"][number]>();
  if ((task.sources?.length ?? 0) > 0) sourceKinds.add("uploaded_source");
  if ((task.visibleDirectories?.length ?? 0) > 0) sourceKinds.add("visible_directory");
  if (sourceKinds.size === 0) return capabilities;
  return capabilities.filter((capability) => capability.sourceKinds.some((kind) => sourceKinds.has(kind)));
}

function relevantOperationProfiles(task: TaskSpec): ReturnType<typeof operationProfileCatalogForPlanning> {
  return operationProfilesForTaskUnderstanding(canonicalTaskUnderstanding(task));
}

function artifactFollowupContextField(task: TaskSpec): { readonly artifactFollowup?: ReturnType<typeof buildArtifactFollowupContext> } {
  const artifactFollowup = buildArtifactFollowupContext(task);
  return artifactFollowup === undefined ? {} : { artifactFollowup };
}

function buildArtifactFollowupContext(task: TaskSpec): {
  readonly schema: "agentloop.artifactFollowup/v1";
  readonly intent: "convert_artifact" | "edit_existing_artifact" | "create_file_from_delivery_text" | "artifact_followup";
  readonly requestedOutputFormat?: string;
  readonly candidateSourceArtifacts: readonly {
    readonly path: string;
    readonly name: string;
    readonly mimeType: string;
    readonly bytes: number;
    readonly runId: string;
    readonly reason: string;
  }[];
  readonly candidateSourceResults: readonly NonNullable<NonNullable<TaskSpec["conversationWorkingSet"]>["resultCards"]>[number][];
  readonly sourceSelectionPolicy: readonly string[];
} | undefined {
  const workset = task.conversationWorkingSet;
  if (workset === undefined) return undefined;
  const text = normalizePlannerText(planningIntentObjective(task)).toLowerCase();
  const requestedOutputFormat = requestedOutputFormatFromText(text);
  const artifactMentioned = /(?:\b(?:artifact|file|pdf|markdown|md|html|docx?|word|txt)\b|文件|产物|这个|该|上(?:一|个)轮|刚才)/iu.test(text);
  const conversionRequested = requestedOutputFormat !== undefined
    && /(?:\b(?:convert|export|render|generate|create|save|produce|make)\b|转|转换|导出|生成|创建|保存|输出|产出|制作)/iu.test(text);
  const editRequested = artifactMentioned
    && /(?:\b(?:edit|update|modify|change|correct|replace|rename|title)\b|编辑|修改|更改|改为|改成|改掉|替换|标题|重命名|修正)/iu.test(text);
  const taskIntent = planningTaskIntent(task);
  const deliveryTextFileRequested = taskIntent.deliverySurface === "workspace_artifact"
    && artifactMentioned
    && /(?:\b(?:generate|create|save|produce|make|write|export)\b|生成|创建|保存|输出|产出|制作|写|导出)/iu.test(text);
  if (!conversionRequested && !editRequested && !deliveryTextFileRequested) return undefined;

  const artifacts = [...workset.reusableArtifacts].reverse();
  const candidates = artifacts
    .map((artifact) => {
      const reason = artifactFollowupReason(artifact, text, requestedOutputFormat, editRequested);
      return reason === undefined ? undefined : {
        path: artifact.path,
        name: artifact.name,
        mimeType: artifact.mimeType,
        bytes: artifact.bytes,
        runId: artifact.runId,
        reason,
      };
    })
    .filter((artifact): artifact is NonNullable<typeof artifact> => artifact !== undefined)
    .slice(0, 5);

  const boundResult = conversationResultInput(task);
  const candidateSourceResults = boundResult === undefined
    ? []
    : [boundResult];
  if (candidates.length === 0 && candidateSourceResults.length === 0) return undefined;
  return {
    schema: "agentloop.artifactFollowup/v1",
    intent: editRequested
      ? "edit_existing_artifact"
      : conversionRequested
        ? "convert_artifact"
        : candidates.length === 0 && deliveryTextFileRequested
          ? "create_file_from_delivery_text"
          : "artifact_followup",
    ...(requestedOutputFormat === undefined ? {} : { requestedOutputFormat }),
    candidateSourceArtifacts: candidates,
    candidateSourceResults,
    sourceSelectionPolicy: [
      "Prefer an explicitly referenced reusable artifact path or file name from conversationWorkingSet.reusableArtifacts.",
      "For editing an existing artifact in place, use computer_patch_file when available and then verify the patched artifact; do not rewrite the whole file unless the required change cannot be expressed as a unique local patch.",
      "For artifact conversion, use convert_artifact when available; prefer reusable Markdown, HTML, text, document, or PPTX artifacts as the conversion source before completed delivery text. PPTX sources currently convert directly to PDF through the portable PPTX renderer.",
      "When the requested source exists only as model-generated or completed delivery Markdown text, first materialize it as a reusable .md artifact with computer_write_file, then pass that artifact to convert_artifact and verify the converted output; never pass raw content to convert_artifact or introduce a separate format-specific converter.",
      "For a candidateSourceResults entry, its result ref is a formal Plan input. Use its compact summary first and read_result with its opaque resultId for needed content; do not substitute source reacquisition merely because the prior result has source lineage.",
      "Use uploaded or original sources only when the user explicitly asks to reanalyze, regenerate from source data, or change source-grounded content.",
    ],
  };
}

function conversationResultInput(task: TaskSpec): NonNullable<NonNullable<TaskSpec["conversationWorkingSet"]>["resultCards"]>[number] | undefined {
  const turnResolution = canonicalTurnResolution(task);
  const target = turnResolution?.targetResult;
  if (target === undefined || turnResolution?.evidenceDemand !== "none") return undefined;
  return task.conversationWorkingSet?.resultCards?.find((item) =>
    item.result.resultId === target.resultId,
  );
}

function runtimeResultBindingsForPlanningTask(task: TaskSpec): readonly RuntimeResultBinding[] {
  return mergeRuntimeResultBindings(task.roundResultBindings ?? [], runtimeResultBindingsForConversationTurn({
    resolution: canonicalTurnResolution(task),
    resultCards: task.conversationWorkingSet?.resultCards,
  }));
}

function artifactFollowupReason(
  artifact: ConversationReusableArtifact,
  text: string,
  requestedOutputFormat: string | undefined,
  editRequested: boolean,
): string | undefined {
  const path = artifact.path.toLowerCase();
  const name = artifact.name.toLowerCase();
  if (path.length > 0 && text.includes(path)) return "explicit_path_match";
  if (name.length > 0 && text.includes(name)) return "explicit_name_match";
  if (editRequested && requestedOutputFormat !== undefined && artifactFormatFamily(path) === requestedOutputFormat) {
    return "requested_existing_artifact_format";
  }
  if (requestedOutputFormat !== undefined && isConvertibleArtifact(artifact.path, artifact.mimeType, requestedOutputFormat)) {
    return "preferred_artifact_conversion_source";
  }
  if (requestedOutputFormat !== undefined && artifactFormatFamily(path) === requestedOutputFormat) {
    return "requested_output_format_artifact";
  }
  return undefined;
}

function truncatePlannerContextText(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum - 3)}...`;
}

function requestedOutputFormatFromText(text: string): string | undefined {
  const targetMatch = text.match(
    /(?:\b(?:convert|export|render|save|generate|create|produce|make)(?:\s+to|\s+as)?\b|转\s*(?:成|为)?|转换\s*(?:成|为)?|导出\s*(?:成|为)?|输出\s*(?:成|为)?|生成\s*(?:一份|一个)?|创建\s*(?:一份|一个)?|保存\s*(?:成|为)?).{0,24}\b(pdf|markdown|md|html|docx?|word|txt)\b/iu,
  );
  const value = targetMatch?.[1] ?? [...text.matchAll(/\b(pdf|markdown|md|html|docx?|word|txt)\b/giu)].at(-1)?.[1];
  if (value === undefined) return undefined;
  return canonicalArtifactFormatFamily(value);
}

function isConvertibleArtifact(path: string, mimeType: string, requestedOutputFormat: string): boolean {
  const source = artifactFormatFamily(path);
  const target = canonicalArtifactFormatFamily(requestedOutputFormat);
  if (source === target) return false;
  if (source === "markdown" || source === "html" || source === "txt" || source === "word") {
    return true;
  }
  if (!["word", "pdf", "html", "markdown", "txt"].includes(target)) return false;
  return /(?:markdown|html|plain|wordprocessingml|msword)/iu.test(mimeType);
}

function artifactFormatFamily(path: string): string | undefined {
  const extension = artifactExtension(path);
  return extension === undefined ? undefined : canonicalArtifactFormatFamily(extension);
}

function artifactExtension(path: string): string | undefined {
  const match = path.toLowerCase().match(/\.([a-z0-9]+)$/u);
  return match?.[1];
}

function summarizePlanningError(message: string): string {
  return message.replace(/\s+/g, " ").trim().slice(0, 220);
}

function roundScopeProposal(value: unknown): Pick<PlanProposal, "roundScope"> {
  const roundScope = parseRoundScope(value);
  return roundScope === undefined ? {} : { roundScope };
}

function nativeTransformationPlanShapes(task: TaskSpec): OutcomePlanShape[] {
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
    if (task.responseOnly === true || conversationResultInput(task) !== undefined
      || isUploadedArtifactTransformationTask(task, taskIntent) || conversationArtifactTransformationTarget(task) !== undefined) {
      throw new AppError("PLANNING_ERROR", "This task consumes a bound result or edits an existing artifact; a research-only Round cannot replace that work", 422);
    }
    return;
  }
  if (scope === undefined) assertRequiredPlanTopology(proposal, planningTaskProfile(task).planTopology);
  const priorResultMaterialization = conversationResultInput(task) !== undefined
    && taskIntent.deliverySurface === "workspace_artifact";
  if (priorResultMaterialization && proposal.steps.some((step) => step.role === "fact_acquisition")) {
    throw new AppError(
      "PLANNING_ERROR",
      "A workspace artifact derived from a bound prior Runtime Result must materialize that formal input in its producer leaf; do not add fact acquisition unless the current user request requires refresh or verification",
      422,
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
  if (uploadedArtifactTransformation || conversationArtifactTransformationTarget(task) !== undefined) {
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
        `An artifact transformation must bind its native primary-builder Skill in the producer leaf.skillBindings; eligible primary-builder Skills: ${primaryBuilderSkillIds.join(", ")}`,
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
  const normalizedSteps: PlanStepProposal[] = proposal.steps.map((step) => {
    const sourceMaterializationNormalized = normalizeUploadedSourceTransformationStep(
      step,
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
    .filter((criterion) => criterion.id !== "requested_goal" && !criterion.id.startsWith("required_fact:"))
    .filter((criterion) => criterion.id.startsWith("result_requirement:") || !isUnrequestedOptionalEnhancementCriterion(criterion.description, canonicalUserInput(task)));
  const successCriteria = coreCriteria.length > 0
    ? coreCriteria
    : [{
      id: `${step.id}-core-result`,
      description: coreSuccessCriterionDescription(step, task),
      source: "planner" as const,
    }];
  for (const fact of step.requiredFacts ?? []) {
    const acquisitionOnly = step.role === "fact_acquisition" && (step.targetIds ?? []).length === 0;
    successCriteria.push({
      id: `required_fact:${fact.id}`,
      description: acquisitionOnly
        ? `Record whether available observations establish this fact and preserve its sources and any unresolved gap for downstream assessment: ${fact.description}. Do not represent an unverified fact as established.`
        : `Establish and deliver this requested fact using observations appropriate to the requirement: ${fact.description}. A related field, a missing provider field, or a caveat that it remains unverified does not satisfy this fact.`,
      source: "planner" as const,
      verification: "model_judged" as const,
      blocking: !acquisitionOnly,
      basis: fact.basis,
    });
  }
  if (step.role !== "fact_acquisition"
    && (step.targetIds ?? []).length > 0) {
    successCriteria.push({
      id: "requested_goal",
      description: `For this leaf's owned delivery targets, fulfill the original user request: ${JSON.stringify(canonicalUserInput(task))}. Preserve its requested properties, facts, concepts, scope and time. Resolver/Plan paraphrases, source fields and Skill output templates cannot authorize substitution or narrowing. A caveat about an unfulfilled requirement records a remaining gap and does not satisfy that requirement.`,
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
  if (constrained.some((sourceId) => stepRequiresToolSourceCapability(step, sourceId, task))) return step;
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
  if (constrained.length === 0 || step.role !== "produce" || conversationResultInput(task) === undefined) return step;
  if (stepRequiresSourceEvidence(step)) return step;
  const explicitlyRequired = new Set(canonicalRequiredToolSourceIds(task));
  const remaining = constrained.filter((sourceId) =>
    explicitlyRequired.has(sourceId) || stepRequiresToolSourceCapability(step, sourceId, task),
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

function stepRequiresToolSourceCapability(
  step: PlanStepProposal,
  sourceId: string,
  task: TaskSpec,
): boolean {
  const declaredCapabilityIds = new Set([
    ...(task.availableTools ?? [])
      .filter((tool) => tool.source?.id === sourceId)
      .flatMap((tool) => tool.source?.capabilities.map((capability) => capability.id) ?? []),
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

function sourceBindingIdentityPolicy(task: TaskSpec): Record<string, unknown> {
  const registered = (task.availableTools ?? [])
    .flatMap((tool) => tool.source === undefined ? [] : [{ id: tool.source.id, aliases: tool.source.aliases ?? [] }]);
  const skillNames = task.availableSkills.map((skill) => skill.name);
  return {
    schema: "agentloop.sourceBindingIdentityPolicy/v1",
    toolSourceRule: "ToolSource selection is Runtime-owned. Declare a capability such as data_asset.ods_read; Runtime resolves it to a current Host ToolSource and applies any user-required source policy.",
    skillRule: "Skill IDs/names and Skill-owned API domains are not ToolSources; use exact skillBindings and declared capabilities.",
    registeredToolSources: registered,
    skillNames,
    inputRule: "inputs selects kind=result, uploaded_source or visible_directory with an exact offered id. ToolSource IDs select no concrete input and grant no source authority.",
  };
}

/**
 * Uploaded-source summaries preserve content semantics, but file transforms
 * need the immutable original bytes. Bind the generic materialization
 * capability to the terminal producer instead of exposing server storage
 * paths or relying on the model to rediscover an inaccessible upload root.
 */
function normalizeUploadedSourceTransformationStep(
  step: PlanStepProposal,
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
  const readySourceIds = (task.sources ?? [])
    .filter((source) => source.status === "ready")
    .map((source) => source.id);
  const boundSourceIds = step.sourceConstraint?.requiredUploadedSourceIds ?? readySourceIds;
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
  const policy = taskEvidencePolicyForTaskUnderstanding(canonicalTaskUnderstanding(task), task.sources);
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

function uniqueEvidenceKinds(values: readonly EvidenceKind[]): EvidenceKind[] {
  return [...new Set(values)];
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
  const evidenceContract = step.evidenceContract;
  if (evidenceContract === undefined) return {
    ...step,
    successCriteria: step.successCriteria.filter((criterion) =>
      !isArtifactDeliveryEvidenceKind(criterion.id) && criterion.id !== "delivery_receipt"
    ),
  };
  const requiredKinds = evidenceContract.requiredKinds.filter((kind) =>
    !isArtifactDeliveryEvidenceKind(kind) && kind !== "delivery_receipt"
  );
  if (requiredKinds.length === 0) return {
    ...step,
    evidenceContract: undefined,
    successCriteria: step.successCriteria.filter((criterion) =>
      !isArtifactDeliveryEvidenceKind(criterion.id) && criterion.id !== "delivery_receipt"
    ),
  };
  return {
    ...step,
    evidenceContract: { ...evidenceContract, requiredKinds },
    successCriteria: requiredKinds.map((kind) => ({
      id: kind,
      description: evidenceCriterionDescription(kind, evidenceContract.caveatPolicy),
      source: "planner",
    })),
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

function parseOutcomePlanProposal(call: ModelToolCall, task: TaskSpec): PlanProposal {
  try {
    let value = requireRecord(call.arguments, "submit_outcome_plan arguments");
    if (value.schema === "agentloop.planDraft/v2" && Array.isArray(value.leaves)) {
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
    if (value.schema === "agentloop.planDraft/v2" && Array.isArray(value.leaves)) {
      const diagnostics = value.leaves.flatMap((leaf: any, index: number) => leaf?.execution?.kind === "conversation"
        && Array.isArray(leaf.targetIds) && leaf.targetIds.some((id: string) => task.canonicalState.targets[id]?.surface === "workspace_artifact")
        ? [planDiagnostic(`leaves[${index}].execution`, leaf.execution, "an explicit Skill or capability method that produces the owned workspace artifact")] : []);
      if (diagnostics.length) throw new AppError("PLANNING_ERROR", "Conversation-only execution cannot produce a workspace artifact", 422, { planDiagnostics: diagnostics });
    }
    if (value.schema === "agentloop.planDraft/v1" || value.schema === "agentloop.planDraft/v2") value = expandPlanDraft(value, canonicalUserInput(task), {
      availableReceiptKinds: [...new Set(planningCapabilitiesForTask(task).flatMap(capability => capability.produces))],
    });
    const schema = parseOutcomePlanSchema(value.schema);
    const shape = parseOutcomePlanShape(value.shape);
    if (!Array.isArray(value.leaves) || value.leaves.length === 0 || value.leaves.length > 20) {
      throw badRequest("leaves must contain between 1 and 20 entries");
    }
    let selectedSkillRoles: readonly SelectedSkillRole[];
    let leaves = value.leaves;
    const submittedRoundScope = parseRoundScope(value.roundScope);
    const localResultTargetIds = submittedRoundScope?.kind === "exploration" ? submittedRoundScope.supportsTargetIds : [];
    if (schema === "agentloop.outcomePlan/v3") {
      if (value.selectedSkillRoles !== undefined || value.selectedSkillIds !== undefined) throw badRequest("OutcomePlan v3 selects Skills only in leaves[].skillBindings; top-level selection is not supported");
      const roles: SelectedSkillRole[] = [];
      leaves = leaves.map((item, index) => {
        const leaf = requireRecord(item, `leaves[${index}]`);
        if (leaf.skillIds !== undefined) throw badRequest(`leaves[${index}].skillIds is a v2 field; v3 uses skillBindings once`);
        if (!Array.isArray(leaf.skillBindings)) throw badRequest(`leaves[${index}].skillBindings must be an array`);
        const bindings = parseSelectedSkillRoles(leaf.skillBindings);
        roles.push(...bindings);
        const { skillBindings: _bindings, ...rest } = leaf;
        return { ...rest, skillIds: [...new Set(bindings.map(binding => binding.skillId))] };
      });
      selectedSkillRoles = [...new Map(roles.map(selection => [`${selection.skillId}:${selection.role}`, selection])).values()];
    } else {
      selectedSkillRoles = parseSelectedSkillRoles(value.selectedSkillRoles);
      if (leaves.some(leaf => requireRecord(leaf, "leaf").skillBindings !== undefined)) throw badRequest("OutcomePlan v2 uses selectedSkillRoles and skillIds; skillBindings requires v3");
    }
    return withHostExecutionContexts({
      schema: "agentloop.outcomePlan/v2",
      goal: requireString(value.goal, "goal", { max: 20_000 }),
      shape,
      selectedSkillRoles,
      ...roundScopeProposal(value.roundScope),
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

/** Typed Admission failure mapped back to the original draft, never inferred
 * from error prose. Keep the corrected ownership and unrelated leaves intact. */
function sourceGroundingDraftDiagnostics(error: AppError, candidate: unknown): readonly PlanDiagnostic[] | undefined {
  if (!error.details?.sourceGrounding || candidate === null || typeof candidate !== "object") return undefined;
  const draft = candidate as { schema?: string; leaves?: Record<string, unknown>[] };
  if (!["agentloop.planDraft/v1", "agentloop.planDraft/v2"].includes(draft.schema ?? "") || !Array.isArray(draft.leaves)) return undefined;
  return draft.leaves.flatMap((leaf, index) => {
    const paths = [`leaves[${index}].requiredFacts`, draft.schema === "agentloop.planDraft/v2"
      ? `leaves[${index}].execution` : `leaves[${index}].requiredCapabilities`,
      ...(draft.schema === "agentloop.planDraft/v1" ? [`leaves[${index}].skillBindings`] : [])];
    return paths.map(path => planDiagnostic(path, path.endsWith("requiredFacts") ? leaf.requiredFacts
      : path.endsWith("execution") ? leaf.execution : path.endsWith("skillBindings") ? leaf.skillBindings : leaf.requiredCapabilities,
      `bind source facts to a currently authorized producer: ${JSON.stringify(error.details!.sourceGrounding)}. Correct the applicable source leaf; retain target ownership, dependencies and unrelated methods.`));
  });
}

function parseOutcomePlanShape(value: unknown): OutcomePlanShape {
  const shape = requireString(value, "shape", { max: 64 });
  if (
    shape === "single_leaf"
    || shape === "fact_then_produce"
    || shape === "multi_deliverable"
    || shape === "pipeline"
    || shape === "recovery_patch"
  ) {
    return shape;
  }
  throw badRequest("shape is invalid");
}

function parseOutcomePlanSchema(value: unknown): "agentloop.outcomePlan/v2" | "agentloop.outcomePlan/v3" {
  if (value === undefined) return "agentloop.outcomePlan/v2";
  const schema = requireString(value, "schema", { max: 128 });
  if (schema !== "agentloop.outcomePlan/v2" && schema !== "agentloop.outcomePlan/v3") {
    throw badRequest("schema must be agentloop.planDraft/v1, agentloop.planDraft/v2, agentloop.outcomePlan/v2 or agentloop.outcomePlan/v3");
  }
  return schema;
}

function parseSelectedSkillRoles(value: unknown): SelectedSkillRole[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) {
    throw badRequest("selectedSkillRoles must be an array with at most 20 entries");
  }
  const seen = new Set<string>();
  return value.map((item, index) => {
    const record = requireRecord(item, `selectedSkillRoles[${index}]`);
    const skillId = requireString(record.skillId, `selectedSkillRoles[${index}].skillId`, { max: 128 });
    const role = parseSkillRole(record.role, index);
    const key = `${skillId}:${role}`;
    if (seen.has(key)) throw badRequest("selectedSkillRoles must not contain duplicates");
    seen.add(key);
    return {
      skillId,
      role,
      reason: requireString(record.reason, `selectedSkillRoles[${index}].reason`, { max: 1_000 }),
    };
  });
}

function parseSkillRole(value: unknown, index: number): SelectedSkillRole["role"] {
  const role = requireString(value, `selectedSkillRoles[${index}].role`, { max: 64 });
  if (role === "primary_builder" || role === "source_provider" || role === "support" || role === "qa") return role;
  throw badRequest(`selectedSkillRoles[${index}].role is invalid`);
}

function parseOutcomeLeaf(value: unknown, index: number, task: TaskSpec, localResultTargetIds: readonly string[] = [], localCompletion?: string): PlanStepProposal {
  const record = requireRecord(value, `leaves[${index}]`);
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
  const requiredFacts = record.requiredFacts === undefined ? [] : parseRequiredFacts(record.requiredFacts, index, task);
  return {
    id: requireString(record.id, `leaves[${index}].id`, { max: 128, pattern: /^[A-Za-z0-9][A-Za-z0-9._-]*$/ }),
    kind: "leaf",
    objective: requireString(record.objective, `leaves[${index}].objective`, { max: 20_000 }),
    requiredFacts,
    dependencies: requireStringArray(record.dependsOn, `leaves[${index}].dependsOn`, 100),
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
      `leaves[${index}].resultRequirements[${position}].targetIds ${JSON.stringify(targets)} must reference this leaf's owning targetIds ${JSON.stringify(ownedTargetIds)}. Copy exact owned IDs. Prerequisite leaves with targetIds: [] must use resultRequirements: [] and preserve source obligations in requiredFacts.`);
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

function parseRequiredFacts(value: unknown, leafIndex: number, task: TaskSpec): NonNullable<PlanStepProposal["requiredFacts"]> {
  if (!Array.isArray(value) || value.length > 20) throw badRequest(`leaves[${leafIndex}].requiredFacts must be an array with at most 20 items`);
  return value.map((entry, index) => {
    const name = `leaves[${leafIndex}].requiredFacts[${index}]`;
    const fact = requireRecord(entry, name);
    const missingFields = PLAN_DRAFT_FACT_FIELDS.filter((field) => fact[field] === undefined);
    if (missingFields.length > 0) {
      throw badRequest(`${name} is missing required fields: ${missingFields.join(", ")}`);
    }
    const evidenceKinds = canonicalStringSet(fact.evidenceKinds, `${name}.evidenceKinds`, 20);
    if (evidenceKinds.length === 0 || evidenceKinds.some((kind) => !(EVIDENCE_KIND_VALUES as readonly string[]).includes(kind))) {
      throw badRequest(`${name}.evidenceKinds must name available evidence kinds`);
    }
    return { id: requireString(fact.id, `${name}.id`, { max: 128 }),
      description: requireString(fact.description, `${name}.description`, { max: 2_000 }), evidenceKinds,
      basis: parseModelFactBasis(fact.basis, `${name}.basis`, task.canonicalState) };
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

/** Compile a deterministic or model-authored semantic draft. Admission still checks authorization and coverage. */
export function compilePlanDraft(draft: PlanDraft | PlanDraftV2, task: TaskSpec): PlanProposal {
  try {
  const proposal = normalizeOutcomePlanProposal(bindRequiredSkillCompanions(
    parseOutcomePlanProposal({ id: "host-draft", name: PLAN_DRAFT_TOOL.name, arguments: draft }, task), task.availableSkills), task);
  assertInitialOutcomePlanShape(proposal, task);
  return proposal;
  } catch (error) {
    if (error instanceof AppError && ["PLANNING_ERROR", "PLAN_NOT_ADMITTED", "BAD_REQUEST"].includes(error.code)) {
      const diagnosticError = error.details?.planningTopology === undefined ? error : new AppError(error.code, error.message, error.status, {
        ...error.details, planDiagnostics: [planDiagnostic("leaves", draft.leaves, JSON.stringify(error.details.planningTopology)),
          ...(draft.shape === undefined ? [] : [planDiagnostic("shape", draft.shape, "the required topology shape")])],
      });
      throw new InitialPlanCompilationError(diagnosticError, draft, task);
    }
    throw error;
  }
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

function readMissingToolSourceDiagnostic(error: AppError): MissingToolSourceDiagnostic | undefined {
  const value = error.details?.planningDiagnostic;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const diagnostic = value as Partial<MissingToolSourceDiagnostic>;
  if (diagnostic.schema !== "agentloop.planningDiagnostic/v1"
    || diagnostic.kind !== "missing_tool_source_binding"
    || !Array.isArray(diagnostic.requiredSourceIds)
    || !diagnostic.requiredSourceIds.every(item => typeof item === "string")
    || !Array.isArray(diagnostic.boundSourceIds)
    || !diagnostic.boundSourceIds.every(item => typeof item === "string")
    || !Array.isArray(diagnostic.eligibleStepIds)
    || !diagnostic.eligibleStepIds.every(item => typeof item === "string")) return undefined;
  return diagnostic as MissingToolSourceDiagnostic;
}

function missingToolSourceBindingDirective(
  diagnostic: MissingToolSourceDiagnostic,
  task: TaskSpec,
): string {
  const sourceNames = new Map((task.availableTools ?? []).flatMap(tool => tool.source === undefined
    ? [] : [[tool.source.id, tool.source.displayName ?? tool.source.id] as const]));
  return [
    "Runtime Admission found required ToolSource bindings missing from the unexecuted Plan.",
    `Required sources: ${JSON.stringify(diagnostic.requiredSourceIds.map(id => ({ id, name: sourceNames.get(id) ?? id })))}`,
    `Already bound sources: ${JSON.stringify(diagnostic.boundSourceIds)}.`,
    `Fact-acquisition steps that may be eligible: ${JSON.stringify(diagnostic.eligibleStepIds)}.`,
    "Revise the same goal and preserve all valid decisions. Bind each required source only to the fact-acquisition leaf that actually uses a capability provided by that source. Do not bind it to delivery, artifact, or unrelated steps; do not invent capabilities or broaden permissions.",
    "If the current Plan has no suitable acquisition leaf, add or restructure the minimum leaf needed to acquire the requested source evidence, and connect it to its consumers. If no authorized capability can use the required source, state the concrete blocker in the Plan.",
  ].join("\n");
}

function autoCompleteRequiredToolSourceBindings(
  proposal: PlanProposal,
  task: TaskSpec,
): { readonly proposal: PlanProposal; readonly sourceIds: readonly string[]; readonly stepIds: readonly string[] } {
  const requiredSourceIds = task.canonicalState.intent.requiredToolSourceIds;
  if (requiredSourceIds.length === 0) return { proposal, sourceIds: [], stepIds: [] };
  const availableTools = task.availableTools ?? [];
  const registeredSources = new Set(availableTools.flatMap(tool => tool.source === undefined ? [] : [tool.source.id]));
  if (requiredSourceIds.some(sourceId => !registeredSources.has(sourceId))) return { proposal, sourceIds: [], stepIds: [] };
  const capabilities = planningCapabilitiesForSelectedSkills({
    selectedSkillIds: proposal.selectedSkillIds,
    availableSkills: task.availableSkills,
    availableToolNames: task.availableToolNames,
    ...(task.availableTools === undefined ? {} : { availableTools: task.availableTools }),
    ...(task.sources === undefined ? {} : { sources: task.sources }),
  });
  const capabilityById = new Map(capabilities.map(capability => [capability.id, capability]));
  const sourceCapability = capabilityById.get("authorized_tool_use");
  if (sourceCapability === undefined) return { proposal, sourceIds: [], stepIds: [] };
  const chosenStepBySource = new Map<string, string>();
  for (const sourceId of requiredSourceIds) {
    if (!sourceCapability.sourceIds?.includes(sourceId)) return { proposal, sourceIds: [], stepIds: [] };
    const candidates = proposal.steps.filter(step => {
      if (step.kind === "milestone" || step.role !== "fact_acquisition") return false;
      const declared = step.requiredCapabilities ?? [];
      const sourceSpecific = declared.some(capabilityId => capabilityId !== "authorized_tool_use"
        && capabilityById.get(capabilityId)?.sourceIds?.includes(sourceId) === true);
      // A generic authorized-tool acquisition is safe to complete only when it
      // has no competing capability that points at another provider.
      const genericOnly = declared.length > 0 && declared.every(capabilityId => capabilityId === "authorized_tool_use");
      return sourceSpecific || genericOnly;
    });
    if (candidates.length !== 1) return { proposal, sourceIds: [], stepIds: [] };
    const step = candidates[0]!;
    const existing = step.sourceConstraint?.requiredToolSourceIds ?? [];
    if (existing.some(id => id !== sourceId)) return { proposal, sourceIds: [], stepIds: [] };
    const alreadySelectedSources = (step.requiredCapabilities ?? []).flatMap(capabilityId =>
      capabilityById.get(capabilityId)?.sourceIds ?? []);
    if (alreadySelectedSources.some(id => id !== sourceId)) return { proposal, sourceIds: [], stepIds: [] };
    chosenStepBySource.set(sourceId, step.id);
  }
  const idsByStep = new Map<string, string[]>();
  for (const [sourceId, stepId] of chosenStepBySource) {
    const ids = idsByStep.get(stepId) ?? [];
    ids.push(sourceId);
    idsByStep.set(stepId, ids);
  }
  const repaired = {
    ...proposal,
    steps: proposal.steps.map(step => {
      const additions = idsByStep.get(step.id);
      if (additions === undefined) return step;
      const sourceConstraint = step.sourceConstraint ?? {};
      return {
        ...step,
        requiredCapabilities: step.requiredCapabilities.includes("authorized_tool_use")
          ? step.requiredCapabilities
          : [...step.requiredCapabilities, "authorized_tool_use"],
        sourceConstraint: {
          ...sourceConstraint,
          requiredToolSourceIds: [...new Set([...(sourceConstraint.requiredToolSourceIds ?? []), ...additions])],
        },
      };
    }),
  };
  return { proposal: repaired, sourceIds: [...chosenStepBySource.keys()], stepIds: [...new Set(chosenStepBySource.values())] };
}

function previewPlanningProposal(proposal: PlanProposal, task: TaskSpec): void {
  admitPlan({
    runId: task.runId,
    proposal,
    availableSkills: task.availableSkills,
    availableToolNames: new Set(task.availableToolNames),
    ...(task.availableTools === undefined ? {} : { availableTools: task.availableTools }),
    availableCapabilities: planningCapabilitiesForSelectedSkills({
      selectedSkillIds: proposal.selectedSkillIds,
      availableSkills: task.availableSkills,
      availableToolNames: task.availableToolNames,
      ...(task.availableTools === undefined ? {} : { availableTools: task.availableTools }),
      ...(task.sources === undefined ? {} : { sources: task.sources }),
    }),
    ...(task.sources === undefined ? {} : { availableUploadedSourceIds: task.sources.map((source) => source.id) }),
    ...(task.visibleDirectories === undefined ? {} : { availableVisibleDirectoryIds: task.visibleDirectories.map((directory) => directory.id) }),
    reusableEvidenceKinds: [...(task.reusableRoundEvidence?.kinds ?? []), ...reusableSourceEvidenceKindsForTurn(
      task.conversationWorkingSet,
      canonicalTurnResolution(task),
    )],
    reusableToolSourceIds: task.reusableRoundEvidence?.toolSourceIds,
    resultBindings: runtimeResultBindingsForPlanningTask(task),
    ...(task.targetScopeIds !== undefined
      ? { targetScopeIds: task.targetScopeIds }
      : {}),
    canonicalState: task.canonicalState,
    admissionPolicy: task.planAdmissionPolicy,
  });
}

function withHostExecutionContexts(proposal: PlanProposal, task: TaskSpec): PlanProposal {
  const contexts = parseHostExecutionContexts(task.executionContexts ?? []);
  if (!contexts.length) return proposal;
  const known = new Set(Object.keys(task.canonicalState.targets));
  if (contexts.some(context => context.targetIds.some(id => !known.has(id)))) throw badRequest("Host execution context names an unknown canonical target");
  return { ...proposal, steps: proposal.steps.map(step => {
    const supports = new Set([...(step.targetIds ?? []), ...(step.requiredFacts ?? []).flatMap(fact => fact.basis?.targetIds ?? []),
      ...roundSupportTargetIds(proposal.roundScope)]);
    const selected = contexts.filter(context => context.targetIds.some(id => supports.has(id)));
    return selected.length ? { ...step, executionContexts: selected } : step;
  }) };
}
