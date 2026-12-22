import { preparePlanner } from "./planner-module.ts";
import type { PlannerModule } from "../module-api/planner.ts";
import { compilePlanDraft } from "./plan-compiler.ts";
import { requestDecision } from "../runtime/decision-request.ts";
import { planningCapabilityView } from "../tools/tool-catalog-view.ts";
import { contextValueSource } from "../runtime/context-presentation.ts";
import { canonicalContextSource } from "../runtime/current-canonical-context.ts";
import { encodeSelectedContext } from "../runtime/selected-context-encoding.ts";
import { assembleStageContext } from "../runtime/stage-context-assembly.ts";
import { USER_AUTHORITY_COPIES } from "../runtime/stage-context-sharing.ts";
import { canonicalDeliveryPlanScope, canonicalRunStateRef, canonicalTaskGoal } from "../runtime/canonical-run-state.ts";
import { planningBasisDigest, planCandidateProgressKey } from "./planning-checkpoint.ts";
import { type InitialPlanningFailure } from "./initial-planning.ts";
import { planningCanonicalView, planningUserAuthority, planningProfileView } from "./decision-view.ts";
import { parseHostExecutionContexts } from "./execution-context.ts";
import { PLAN_DRAFT_V2_TOOL, DELIVERY_PLAN_DRAFT_V2_TOOL, planDraftToolForCurrentMethods } from "./plan-draft.ts";
import { PLAN_FIELD_CORRECTION_TOOL } from "./plan-correction.ts";
import { readPlanDiagnostics, planDiagnostic, applyPlanFieldEdits, type PlanDiagnostic } from "./plan-diagnostics.ts";
import { renderPromptBlocks } from "../runtime/prompt-sections.ts";
import { AppError } from "../shared/errors.ts";
import { selectedFiles, planningInputFacts } from "./selected-inputs.ts";
import type { ModelAdapter, ModelInvocation, ModelToolCall, RuntimeContextSnapshot, RuntimeEventSink } from "../runtime/contracts.ts";
import { completeWithStreaming } from "../runtime/model-streaming.ts";
import { USER_AUTHORITY_INSTRUCTION, USER_DELIVERY_SCOPE_INSTRUCTION } from "../runtime/user-authority.ts";
import { taskEvidencePolicyForTaskUnderstanding, uploadedSourcePlanningContext } from "../runtime/task-intent.ts";
import { buildDynamicSystemPromptRepresentation, formatPracticePromptAugmentation, buildTaskProfile, type PlanTopologyRequirement, type TaskProfile } from "../runtime/dynamic-prompt.ts";
import { formatAvailableSkills } from "../skills/skill-context.ts";
import { hasSkillSourceContract } from "../skills/agentloop-metadata.ts";
import type { EvidenceKind, PlanProposal, PlanningCapability, PlanningDriver, SelectedSkillRole, TaskSpec } from "./contracts.ts";
import { admitPlan } from "./admission.ts";
import { WORKSPACE_ARTIFACT_DELIVERY_FACTS } from "./artifact-delivery-contract.ts";
import { resolveCapabilityGaps, resolveSourceGroundingGap } from "./capability-resolution.ts";
import { planningCapabilitiesForSelectedSkills, skillSourceProviderCapabilityId } from "./step-execution-binding.ts";
import { mergeRuntimeResultBindings, runtimeResultBindingsForConversationTurn, type RuntimeResultBinding } from "../runtime/runtime-result.ts";
import { assertCanonicalDeliveryTargetInventory } from "../runtime/canonical-run-state.ts";
import { PLANNING_INPUT_TOOL, requirePlanningInput } from "./planning-input.ts";
import {
  canonicalRequiredToolSourceIds,
  canonicalTaskUnderstanding,
  canonicalTurnResolution,
  canonicalUserInput,
  conversationResultInputs,
  directDeliveryMethods,
  nativePrimaryBuilderSkillIds,
  nativeTransformationPlanShapes,
  compilePlanCandidate,
  planningCapabilitiesForTask,
  planningEvidenceSources,
  planningTaskProfile,
  relevantOperationProfiles,
  withHostExecutionContexts,
} from "./plan-compiler.ts";
export { compilePlanDraft } from "./plan-compiler.ts";

// A plan can expose independent evidence gaps (for example, source grounding
// followed by a structured schema receipt). The deployment may raise this
// bounded repair budget for complex workflows, but the Planner remains the
// authority that validates it before a model is invoked.
export const DEFAULT_MAX_PLANNING_TURNS = 4;

export const MAX_SUPPORTED_PLANNING_TURNS = 64;

const SUBMIT_OUTCOME_PLAN_TOOL = PLAN_DRAFT_V2_TOOL;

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

export interface GraphRequestOptions {
  /** Bounded number of OutcomePlan contract-repair attempts for one Run. */
  readonly maxPlanningTurns?: number;
}

const PLANNING_MAX_OUTPUT_TOKENS = 8_192;

export class GraphDecisionRuntime implements PlanningDriver {
  readonly identity: PlanningDriver["identity"];
  private readonly module: PlannerModule;
  private readonly model: ModelAdapter;
  private readonly maxPlanningTurns: number;

  constructor(module: PlannerModule, model: ModelAdapter, options: GraphRequestOptions = {}) {
    this.module = module;
    const { id, version, kind } = module.descriptor;
    this.identity = { id, version, kind };
    this.model = model;
    this.maxPlanningTurns = planningTurnLimit(options.maxPlanningTurns);
  }

  async repair(task: TaskSpec, failure: InitialPlanningFailure, signal?: AbortSignal, emit?: RuntimeEventSink, checkAccess?: () => Promise<void>): Promise<PlanProposal> {
    return this.plan({ ...task, planningCheckpoint: { schema: "agentloop.planningCheckpoint/v1", basisDigest: planningBasisDigest(task),
      revision: failure.draftRevision ?? failure.attempt, admissionRejected: true, candidate: failure.draft, diagnostics: failure.diagnostics, feedback: failure.feedback } }, signal, emit, checkAccess);
  }

  async plan(task: TaskSpec, signal?: AbortSignal, emit?: RuntimeEventSink, checkAccess?: () => Promise<void>): Promise<PlanProposal> {
    const pinned = task.canonicalState.executionProtocol?.planningDraft;
    if (pinned !== undefined && pinned !== "v2") throw new AppError("PLANNING_ERROR", "The persisted planning protocol is retired; start a new Run", 409,
      { reason: "retired_planning_protocol" });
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
      return withHostExecutionContexts(responseOnlyPlan(task), task);
    }
    const messages: ModelInvocation["messages"] = [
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
      type: "planning.skills.role_candidates",
      data: {
        candidateCount: selectedSkillRoles.length,
        skills: selectedSkillRoles,
      },
    });
    let runtimeDirective: string | undefined;
    const basisDigest = planningBasisDigest(task);
    let rejectedDraft: { revision: number; candidate: unknown; diagnostics: readonly PlanDiagnostic[]; feedback: string } | undefined =
      !task.planningCheckpoint?.methodSelection && task.planningCheckpoint?.basisDigest === basisDigest ? task.planningCheckpoint : undefined;
    if (task.planningCheckpoint) await emit?.({ type: "planning.draft.checkpoint", data: {
      reused: rejectedDraft !== undefined, reason: rejectedDraft ? "same_decision_basis" : "decision_basis_changed",
      revision: task.planningCheckpoint.revision, basisDigest,
    } });
    // Revalidate persisted candidates against today's parser and admission.
    // Old diagnostic edit scopes must not preserve a now-repaired dead end.
    if (rejectedDraft?.candidate !== undefined && !task.planningCheckpoint?.admissionRejected) {
      try {
        const result = compilePlanCandidate(rejectedDraft.candidate, planningTask);
        if (!result.ok) throw result.error;
        const { proposal } = result;
        previewPlanningProposal(proposal, planningTask);
        await emit?.({ type: "planning.outcome_plan.admitted", data: { shape: proposal.shape, leafCount: proposal.steps.length, revalidated: true } });
        return proposal;
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        rejectedDraft = { ...rejectedDraft, diagnostics: readPlanDiagnostics(error.details) ?? [], feedback: error.message };
      }
    }
    const checkpoint = rejectedDraft ? task.planningCheckpoint : undefined;
    if (checkpoint?.graphStop) throw new AppError("PLANNING_ERROR", checkpoint.feedback || "Work graph correction stopped", 422,
      { initialPlanningTechnicalFailure: true, planningCorrectionExhausted: true, planningCorrectionReason: checkpoint.graphStop });
    const firstTurn = checkpoint ? Math.max(checkpoint.revision, checkpoint.dispatchedTurn ?? 0) + 1 : 1;
    // Requesting the graph spends a turn but supplies no rejected candidate.
    if (checkpoint?.graphRequested) rejectedDraft = undefined;
    if (firstTurn > this.maxPlanningTurns) throw new AppError("PLANNING_ERROR", rejectedDraft?.feedback || "Planning budget exhausted", 422,
      { planningDraftBudgetExhausted: true, initialPlanningTechnicalFailure: true, revision: firstTurn - 1 });
    for (let turn = firstTurn; turn <= this.maxPlanningTurns; turn += 1) {
      const localCorrection = rejectedDraft !== undefined && isJsonObject(rejectedDraft.candidate) && rejectedDraft.diagnostics.length > 0
        && rejectedDraft.diagnostics.every(item => item.path && item.allowedPaths.includes(item.path)) ? rejectedDraft : undefined;
      const deliveryMethods = directDeliveryMethods(planningTask);
      const submissionTool = localCorrection ? PLAN_FIELD_CORRECTION_TOOL : submitOutcomePlanToolForTask(planningTask, deliveryMethods);
      let facts!: Readonly<Record<string, unknown>>;
      const project = (view: Readonly<Record<string, unknown>>) => { facts = view; };
      const runtimeContext = localCorrection !== undefined && !localCorrection.diagnostics.some(item => item.pointer === "/leaves")
        ? planningFieldCorrectionContext(planningTask, turn, localCorrection, runtimeDirective, project)
        : (() => {
          const context = planningRuntimeContext(planningTask, turn, runtimeDirective, taskProfile, selectedSkillRoles, deliveryMethods, project);
          return {
            ...context,
            ...renderPromptBlocks([{ key: "runtime.base", content: context.content, sections: context.promptSections?.sections },
              ...(rejectedDraft === undefined ? [] : [{ key: "runtime.correction", content: JSON.stringify({
                schema: "agentloop.planDraftCorrection/v1", ...rejectedDraft,
                instruction: "Preserve the latest candidate's valid decisions while correcting this rejection. This candidate has not executed.",
              }) }])]),
          };
        })();
      const prepared = preparePlanner(this.module, planningTask, "work_graph", facts, rejectedDraft);
      if (prepared.kind === "proposal") {
        if (!("schema" in prepared.proposal)) throw new AppError("PLANNING_ERROR", "Expected a work graph", 422);
        const proposal = compilePlanDraft(prepared.proposal, planningTask);
        previewPlanningProposal(proposal, planningTask);
        return proposal;
      }
      const systemBlocks = buildDynamicSystemPromptRepresentation({ phase: "planning",
        baseInstructions: [prepared.prompt.instructions, USER_AUTHORITY_INSTRUCTION, USER_DELIVERY_SCOPE_INSTRUCTION],
        contractLines: [...(prepared.prompt.contractLines ?? [])],
        extraLines: taskProfile.practices?.length ? [formatPracticePromptAugmentation(taskProfile.practices)] : [] });
      const invocation: ModelInvocation = {
        runId: task.runId,
        systemPrompt: systemBlocks.content, systemPromptSections: systemBlocks.promptSections,
        phase: "planning",
        plannerRequest: true,
        runtimeContext,
        messages,
        tools: [submissionTool, PLANNING_INPUT_TOOL],
        toolChoice: "required",
        maxOutputTokens: Math.min(PLANNING_MAX_OUTPUT_TOKENS, this.model.limits.maxOutputTokens),
      };
      const response = await requestDecision(signal, emit, {
        type: "planning.turn.started",
        data: { turn, purpose: "work_graph", basisDigest, runtimeContextId: runtimeContext.id, loadedSkillCount: 0, pendingSkillCount: 0,
          hasRuntimeDirective: runtimeDirective !== undefined, toolCount: invocation.tools.length,
          repairMode: runtimeDirective === undefined ? "none" : "contract_retry", messageCount: messages.length },
      }, async () => emit === undefined
        ? withoutReasoningContent(await this.model.complete(invocation, signal))
        : completeWithStreaming({ model: this.model, invocation, emit, signal,
          base: { phase: "planning", turn }, suppressReasoningContent: true }), checkAccess);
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
      const inputCall = response.toolCalls.length === 1
        && response.toolCalls[0]?.name === PLANNING_INPUT_TOOL.name ? response.toolCalls[0] : undefined;
      // A rejected edit has no effects on the saved draft. Keep its exact
      // candidate and edit scope available for another local correction.
      const candidate = mergedCandidate ?? outcomePlanCalls[0]?.arguments ?? (correctionError ? localCorrection?.candidate : undefined);
      if (!inputCall) await emit?.({ type: "planning.draft.received", data: { revision: turn, baseRevision: localCorrection?.revision,
        complete: response.finishReason !== "length", protocol: (candidate as { schema?: string } | undefined)?.schema ?? "agentloop.planDraft/v2", basisDigest, privatePlanDraft: response.finishReason === "length" ? undefined : candidate } });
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

      let diagnosticCandidate: PlanProposal | undefined;
      let failureStage: "response" | "proposal" | "shape" | "admission" = "response";
      try {
        if (inputCall && response.finishReason !== "length") requirePlanningInput(inputCall.arguments, "plan", planningTask);
        if (correctionError) throw correctionError;
        if (response.finishReason === "length") {
          throw planningResponseError("Planner response was truncated", turn, response);
        }
        if (response.toolCalls.length !== 1 || outcomePlanCalls.length !== 1) {
          throw planningResponseError("Planner must submit exactly one structured submit_outcome_plan call", turn, response);
        }
        const result = compilePlanCandidate(candidate, planningTask);
        if (!result.ok) {
          failureStage = result.stage;
          diagnosticCandidate = result.diagnosticCandidate;
          throw result.error;
        }
        const { proposal } = result;
        diagnosticCandidate = proposal;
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
        if (error instanceof AppError && error.code === "HUMAN_LOOP_REQUIRED" && error.details?.planningInput === true) throw error;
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
        const sourceProviderViolations = boundSourceProviderContractViolations(planningTask, diagnosticCandidate);
        // Capability recovery is already bounded by the Planner's configured
        // turn budget. A second gap can depend on the producer added for the
        // first one, so a separate fixed retry ceiling can terminate a valid
        // repair sequence before the Planner has a chance to combine them.
        const resolution = capabilityRecoveryCount < this.maxPlanningTurns - 1
          && isCapabilityRecoveryFailure(planningError)
          && sourceProviderViolations.length === 0
          ? resolveCapabilityRecovery(planningTask, diagnosticCandidate, isSourceGroundingFailure(planningError))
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
          : localCorrection && response.finishReason === "length"
          ? { kind: "arguments" as const, directive: "The previous edit was truncated and discarded. Submit only the diagnosed field edits against the retained revision." }
          : plannerContractRetryDirective(planningError, response, outcomePlanCalls, planningTask);
        // A repaired proposal can expose a different violation in the same
        // contract family. Stop repeated failures, not distinct corrections;
        // maxPlanningTurns still bounds the entire sequence.
        const repairKey = contractRetry === undefined ? undefined : JSON.stringify([contractRetry.kind, planningError.message, planCandidateProgressKey(response.finishReason === "length" ? localCorrection?.candidate : candidate)]);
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

export function planningTurnLimit(value: number | undefined): number {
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
  const goal = canonicalTaskGoal(task.canonicalState.intent);
  const targetIds = canonicalDeliveryPlanScope(task.canonicalState, task.targetScopeIds).outstandingTargets.map(t => t.targetId);
  return {
    goal,
    schema: "agentloop.outcomePlan/v2",
    shape: "single_leaf",
    selectedSkillRoles: [],
    selectedSkillIds: [],
    steps: [{
      id: "response",
      objective: goal,
      dependencies: [],
      role: "deliver",
      skillIds: [],
      requiredCapabilities: ["conversation_delivery"],
      targetIds,
      successCriteria: [{
        id: "answered", description: "The answer addresses the current user request and preserves material uncertainty.",
        source: "planner",
        verification: "model_judged",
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
  const results = conversationResultInputs(task);
  if (
    !results.length
    || planningError.details?.reason !== "bound_result_reacquisition"
  ) return undefined;
  return {
    kind: "prior_result_materialization",
    directive: [
      "Your previous OutcomePlan attempted to reacquire facts even though Runtime has bound a prior Runtime Result as the formal input for this artifact continuation.",
      `Validation error: ${summarizePlanningError(planningError.message)}.`,
      `Bound Result IDs: ${results.map(item => item.result.resultId).join(", ")}.`,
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
    "A Skill is not a ToolSource, uploaded file, or visible directory. Bind Skills through leaf.execution.bindings and source-provider capabilities. In inputs, use kind=uploaded_source only for uploaded file IDs, kind=tool_source only for registered ToolSource IDs, and kind=visible_directory only for visible directory IDs.",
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
      "Bind exactly the Skill that owns the native input format in the single producer leaf.execution.bindings with role=primary_builder.",
      "Do not create a source-summary/fact-acquisition leaf, and do not copy an eligible Skill into the Plan unless that leaf executes it.",
    ].join("\n"),
  };
}

function isCapabilityRecoveryFailure(error: AppError): boolean {
  return readPlanDiagnostics(error.details)?.some(item => item.code === "UNPRODUCIBLE_RECEIPTS") === true
    || isSourceGroundingFailure(error);
}

function isSourceGroundingFailure(error: AppError): boolean {
  return error.details?.sourceGrounding !== undefined;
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
  proposal: PlanProposal | undefined,
) {
  if (!proposal) return [];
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
  proposal: PlanProposal | undefined,
  sourceGroundingRequired: boolean,
): {
  readonly task: TaskSpec;
  readonly selectedSkillRoles: readonly SelectedSkillRole[];
  readonly directive: string;
  readonly gapCount: number;
  readonly candidateCapabilityIds: readonly string[];
  readonly candidateSkillIds: readonly string[];
} | undefined {
  if (!task.capabilityRecovery || !proposal) return undefined;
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
    "Submit exactly one submit_outcome_plan call. Select execution from the advertised methods.",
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
    "Keep valid decisions. Select Skills in execution.bindings or capabilities in execution.capabilityIds. Use only current leaf keys for dependsOn.",
    `Authorized execution capability IDs: ${JSON.stringify([...new Set(allowedCapabilityIds)].sort())}.`,
  ].join("\n");
}

function plannerOutcomePlanArgumentsDirective(call: ModelToolCall, planningError: AppError): string {
  if (isJsonObject(call.arguments)) {
    return [
      "Your previous submit_outcome_plan call violated the tool's argument schema before Runtime Admission.",
      `Validation error: ${summarizePlanningError(planningError.message)}.`,
      "Submit exactly one corrected submit_outcome_plan call for the same user goal, preserving all required fields in the tool schema.",
      "Do not execute work, call execution tools, load Skills, or declare completion during planning.",
    ].join("\n");
  }
  return [
    "Your previous submit_outcome_plan tool call was rejected because its arguments were not a JSON object.",
    `Validation error: ${summarizePlanningError(planningError.message)}.`,
    `Observed argument type: ${plannerArgumentType(call.arguments)}.`,
    "Call submit_outcome_plan again with arguments as a structured object, not as a JSON string or prose.",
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
  project: (facts: Readonly<Record<string, unknown>>) => void,
): RuntimeContextSnapshot {
  const fields = new Set(rejectedDraft.diagnostics.flatMap(item => item.pointer.split("/").slice(1)
    .map(part => part.replaceAll("~1", "/").replaceAll("~0", "~"))));
  const corrects = (...names: readonly string[]) => names.some(name => fields.has(name));
  const options: Record<string, unknown> = {};
  if (corrects("targetIds", "roundScope", "resultRequirements", "execution")) {
    options.targets = Object.values(task.canonicalState.targets).map(target => ({
      id: target.targetId, purpose: target.purpose, surface: target.surface, kind: target.kind,
      ...(target.format === undefined ? {} : { format: target.format }),
    }));
  }
  if (corrects("execution")) {
    options.executionSchema = (submitOutcomePlanToolForTask(task).inputSchema as Record<string, any>).properties.leaves.items.properties.execution;
  }
  if (corrects("skillBindings", "bindings", "skillId", "execution")) {
    options.availableSkills = task.availableSkills.map(skill => ({ id: skill.id, name: skill.name, description: skill.description }));
  }
  if (corrects("requiredCapabilities", "additionalCapabilityIds", "capabilityIds", "execution", "receipts", "evidenceKinds")) {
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
  project(block);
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
  deliveryMethods?: ReturnType<typeof directDeliveryMethods>,
  project?: (facts: Readonly<Record<string, unknown>>) => void,
): RuntimeContextSnapshot {
  const stageInputs = assembleStageContext({ scope: { ...canonicalRunStateRef(task.canonicalState), phase: "planning" },
    required: [
      { key: "userAuthority", sourceId: "planning:user-authority", role: "goal", value: planningUserAuthority(task) },
      { key: "canonicalRunState", sourceId: "planning:current-canonical-facts", role: "facts", value: planningCanonicalView(task) },
      { key: "sources", sourceId: "planning:source-catalog", role: "input", value: task.sources ?? [] },
      { key: "visibleDirectories", sourceId: "planning:directory-catalog", role: "input", value: task.visibleDirectories ?? [] },
      { key: "availableCapabilities", sourceId: "planning:available-capabilities", role: "capabilities",
        value: planningCapabilityView(planningCapabilitiesForTask(task),
          (task.availableTools ?? []).filter(tool => task.availableToolNames.includes(tool.name)),
          task.canonicalState.intent.turnResolution?.mode === "reply") },
    ], advisoryKeys: ["memoryProjection"], supporting: {
    schema: "agentloop.planningDecisionView/v1",
    ...(task.executionContexts?.length ? { executionContexts: parseHostExecutionContexts(task.executionContexts) } : {}),
    ...(canonicalRequiredToolSourceIds(task).length ? { requiredToolSourceIds: canonicalRequiredToolSourceIds(task) } : {}),
    ...(task.workspaceFacts === undefined ? {} : { workspaceFacts: task.workspaceFacts }),
    sourceBindingIdentityPolicy: sourceBindingIdentityPolicy(task),
    uploadedSourceContext: uploadedSourcePlanningContext(task.sources ?? []),
    taskProfile: planningProfileView(taskProfile),
    candidateSkillRoles: selectedSkillRoles,
    ...(deliveryMethods?.size ? { directDeliveryTargetIds: [...deliveryMethods.keys()] } : {}),
    ...(task.continuationSkillIds?.length ? { continuationSkillIds: task.continuationSkillIds } : {}),
    ...(task.roundResultBindings === undefined ? {} : { roundResultBindings: task.roundResultBindings }),
    ...(task.priorRoundResult === undefined ? {} : { priorRoundResult: task.priorRoundResult }),
    ...(task.targetScopeIds === undefined ? {} : { targetScopeIds: task.targetScopeIds }),
    ...(task.conversationWorkingSet?.failedBoundaries.length ? { failedBoundaries: task.conversationWorkingSet.failedBoundaries } : {}),
    ...(task.memoryProjection === undefined ? {} : { memoryProjection: task.memoryProjection,
      memoryPolicy: "Scoped advisory reference, never fresh observation, authority or completion. Rebind current subject, period, sources and conditions; verify coverage and gaps." }),
    ...(task.planningExtensionContexts?.length ? { planningExtensionContexts: task.planningExtensionContexts } : {}),
    ...planningInputFacts(task),
    evidenceContractPolicy: evidenceContractPolicyForTask(task, taskProfile, selectedSkillRoles),
  } });
  const decisionView = stageInputs.view;
  project?.(decisionView);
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

function submitOutcomePlanToolForTask(task: TaskSpec, methods?: ReturnType<typeof directDeliveryMethods>): ModelInvocation["tools"][number] {
  const capabilities = planningCapabilitiesForTask(task);
  return planDraftToolForCurrentMethods(methods?.size ? DELIVERY_PLAN_DRAFT_V2_TOOL : PLAN_DRAFT_V2_TOOL, {
    skillIds: task.availableSkills.map(skill => skill.id), capabilityIds: capabilities.map(capability => capability.id),
    receiptKinds: capabilities.flatMap(capability => capability.produces),
    selectedFileIds: selectedFiles(task.canonicalState.intent.turnResolution).map(item => item.id),
    artifactTargetIds: Object.values(task.canonicalState.targets).filter(target => target.surface === "workspace_artifact").map(target => target.targetId),
  });
}

function evidenceContractPolicyForTask(
  task: TaskSpec,
  taskProfile: TaskProfile,
  selectedSkillRoles: readonly SelectedSkillRole[],
): Record<string, unknown> {
  const taskEvidencePolicy = taskEvidencePolicyForTaskUnderstanding(canonicalTaskUnderstanding(task), planningEvidenceSources(task));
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
        note: sourceBoundCapabilities.some(capability => capability.id === "uploaded_source_read")
          ? "When the artifact must use an uploaded source, select its exact ID in inputs. Runtime binds the authorized upload reader to that leaf. Keep the artifact builder on the producing leaf; acquire the source there unless a separate reusable prerequisite is needed. Require only evidence justified by the task and supported by the selected source."
          : "A provider's available receipt kinds are not all completion gates. The acquisition leaf requires only task-justified evidence from its bound source-provider interface. A Markdown/document output belongs to the dependent produce leaf and does not upgrade source evidence requirements.",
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

function runtimeResultBindingsForPlanningTask(task: TaskSpec): readonly RuntimeResultBinding[] {
  return mergeRuntimeResultBindings(task.roundResultBindings ?? [], runtimeResultBindingsForConversationTurn({
    resolution: canonicalTurnResolution(task),
  }));
}

function summarizePlanningError(message: string): string {
  return message.replace(/\s+/g, " ").trim().slice(0, 220);
}

function sourceBindingIdentityPolicy(task: TaskSpec): Record<string, unknown> {
  const registered = (task.availableTools ?? [])
    .flatMap((tool) => tool.source === undefined ? [] : [{ id: tool.source.id, aliases: tool.source.aliases ?? [] }]);
  const skillNames = task.availableSkills.map((skill) => skill.name);
  return {
    schema: "agentloop.sourceBindingIdentityPolicy/v1",
    toolSourceRule: "ToolSource selection is Runtime-owned. Declare a capability such as data_asset.ods_read; Runtime resolves it to a current Host ToolSource and applies any user-required source policy.",
    skillRule: "Skill IDs/names and Skill-owned API domains are not ToolSources; use execution.bindings and declared capabilities.",
    registeredToolSources: registered,
    skillNames,
    inputRule: "inputs selects kind=result, uploaded_source or visible_directory with an exact offered id. ToolSource IDs select no concrete input and grant no source authority.",
  };
}

/** Typed Admission failure mapped back to the original draft, never inferred
 * from error prose. Keep the corrected ownership and unrelated leaves intact. */
function sourceGroundingDraftDiagnostics(error: AppError, candidate: unknown): readonly PlanDiagnostic[] | undefined {
  if (!error.details?.sourceGrounding || candidate === null || typeof candidate !== "object") return undefined;
  const draft = candidate as { schema?: string; leaves?: Record<string, unknown>[] };
  if (draft.schema !== "agentloop.planDraft/v2" || !Array.isArray(draft.leaves)) return undefined;
  return draft.leaves.flatMap((leaf, index) => {
    const sourceGrounding = error.details!.sourceGrounding as { evidenceDemand?: string; minimumEvidenceKinds?: readonly string[];
      requiredEvidenceKinds?: readonly string[]; sourceMethods?: readonly { id: string; sourceIds?: readonly string[]; produces?: readonly string[] }[];
      availableProducers?: readonly { id: string; produces?: readonly string[] }[] };
      const path = `leaves[${index}].execution`;
      const eligible = (sourceGrounding.sourceMethods ?? []).map(producer => ({ id: producer.id, sourceIds: producer.sourceIds ?? [] }));
      const expected = [
        `This ${sourceGrounding.evidenceDemand ?? "source-grounded"} request needs source evidence, but this leaf does not bind a source-producing method.`,
        `Select an authorized source capability that produces ${JSON.stringify(sourceGrounding.minimumEvidenceKinds ?? ["source_summary"])}.`,
        `Eligible capabilities and their ToolSource IDs: ${JSON.stringify(eligible)}.`,
        "Keep exact existing Result or uploaded-source references in inputs only when they are actual inputs. Do not edit inputs, copy provenance into receipts, or change ownership/dependencies to repair this method gap.",
      ].join(" ");
      return [planDiagnostic(path, leaf.execution, expected)];
  });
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

function previewPlanningProposal(proposal: PlanProposal, task: TaskSpec): void {
  if (task.planningPurpose === "work_transition") {
    const { roundScope: _submitted, ...decisions } = proposal;
    proposal = { ...decisions, ...(task.workTransitionScope === undefined ? {} : { roundScope: task.workTransitionScope }) };
  }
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
    reusableResultEvidence: task.reusableResultEvidence,
    priorRoundInputs: task.priorRoundResult?.resultRefs,
    resultBindings: runtimeResultBindingsForPlanningTask(task),
    availableResultRefs: task.availableResults?.map(card => card.result),
    ...(task.targetScopeIds !== undefined
      ? { targetScopeIds: task.targetScopeIds }
      : {}),
    canonicalState: task.canonicalState,
    admissionPolicy: task.planAdmissionPolicy,
  });
}
