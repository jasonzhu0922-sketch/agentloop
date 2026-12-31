import { selectedUploadIds, selectedFiles } from "../planning/selected-inputs.ts";
import { activationPrerequisiteMet, unsatisfiedToolCapabilities, unresolvedToolSourceIds } from "../planning/step-execution-binding.ts";
import { uploadInputFacts } from "../planning/step-execution-binding.ts";
import { resolveCapabilityRequirements } from "../planning/capability-requirements.ts";
import type { PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import { TEMPORAL_SCOPE_SPEC_SCHEMA } from "./runtime-clock.ts";
import { renderPromptBlocks } from "./prompt-sections.ts";
import { RecoveryContext, completeRecoveryContext } from "./recovery-context.ts";
import { PLAN_DRAFT_V2_TOOL, planDraftToolForCurrentMethods, type PlanDraftV2Input } from "../planning/plan-draft.ts";
import { canonicalContextSource } from "./current-canonical-context.ts";
import { observationHash } from "./observation-identity.ts";
import { AppError, badRequest } from "../shared/errors.ts";
import { requireRecord, requireString, requireStringArray } from "../shared/validation.ts";
import type {
  ExecutionPlan,
  FailedBoundary,
  PlanProposal,
  PlanningCapability,
  PlanningToolSummary,
  TaskSpec,
} from "../planning/contracts.ts";
import { canonicalDeliveryPlanScope, type CanonicalGoalGap, type CanonicalRunState } from "./canonical-run-state.ts";
import type { ModelAdapter, RuntimeEventSink } from "./contracts.ts";
import type { RuntimeActionRecord } from "./runtime-action-repository.ts";
import { buildUserAuthorityContext, projectUserAuthorityForPrompt, USER_AUTHORITY_INSTRUCTION, type RuntimeUserAuthorityContext } from "./user-authority.ts";
import { assembleStageContext } from "./stage-context-assembly.ts";
import type { RuntimeResultCard } from "./runtime-result.ts";
import { planningCapabilityView } from "../tools/tool-catalog-view.ts";

export type RecoveryDecisionKind = "resume_step" | "revise_plan" | "ask_user" | "fail";

export interface RecoveryDecisionProposal {
  readonly actionId: string;
  readonly expectedActionRevision: number;
  readonly decision: RecoveryDecisionKind;
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
  readonly planRevision?: PlanProposal;
  readonly question?: string;
}

export interface RecoveryPlannerInput {
  /** Controlled prompt comparison; does not change durable evidence. */
  readonly includeJsonReadState?: boolean;
  readonly runId: string;
  /** Runtime compiler with the current full catalog; never serialized to a model. */
  readonly compilePlan?: (draft: PlanDraftV2Input) => PlanProposal;
  readonly userInput: string;
  readonly workspaceId?: string;
  readonly action: RuntimeActionRecord;
  readonly plan?: ExecutionPlan;
  readonly failedBoundary?: FailedBoundary;
  readonly events: readonly Readonly<{ seq: number; type: string; data: Readonly<Record<string, unknown>> }>[];
  /** Server-authored ordered lifecycle for evidence relevant to the failed
   * boundary. Later state never proves an earlier call's prerequisites. */
  readonly evidenceTimeline?: readonly import("../planning/contracts.ts").PersistedEvidenceTimelineEntry[];
  readonly userResponses: readonly Readonly<{ actionId: string; response: string; createdAt: number }>[];
  readonly canonicalGap?: CanonicalGoalGap;
  readonly canonicalState: CanonicalRunState;
  readonly userAuthority?: RuntimeUserAuthorityContext;
  readonly actions?: readonly RuntimeActionRecord[];
  readonly sources?: TaskSpec["sources"];
  readonly visibleDirectories?: TaskSpec["visibleDirectories"];
  readonly availableTools?: readonly PlanningToolSummary[];
  readonly availableSkills?: readonly { readonly contentHash?: string; readonly package?: { readonly packageHash: string };
    readonly requires?: readonly string[]; readonly id: string; readonly name: string; readonly description: string }[];
  readonly availableCapabilities?: readonly PlanningCapability[];
  /** Rejected candidates remain in audit. Only their diagnostics enter the model view. */
  readonly revisionFeedback?: readonly RecoveryRevisionFeedback[];
  /** Readable producer records offered for explicit input selection, not acceptance evidence. */
  readonly availableResults?: readonly (Pick<RuntimeResultCard, "result" | "producer" | "kind" | "characters" | "temporalContext">
    & { readonly content: string; readonly selections?: readonly unknown[]; readonly publication: import("./runtime-result.ts").RuntimeResultRecord["publication"]; readonly payloadSha256: string;
      readonly inputs?: import("./runtime-result.ts").RuntimeResultRecord["inputs"];
      readonly evidenceKinds?: readonly string[]; readonly uploadedSourceId?: string; readonly toolSourceIds?: readonly string[] })[];
}

export interface RecoveryRevisionFeedback {
  readonly attempt: number;
  readonly stage: string;
  readonly code: string;
  readonly feedback: string;
  readonly evidenceRefs: readonly string[];
  readonly proposal?: unknown;
  readonly correction?: RecoveryRevisionCorrection;
  readonly definitionChanges?: unknown;
  readonly resultHandoff?: { readonly resultId: string; readonly sourceStepId?: string | null; readonly consumerStepId?: string; readonly reason?: string; readonly repairFields?: readonly string[] };
}

export interface RecoveryRevisionCorrection {
  readonly invalidField: string;
  readonly diagnostics?: readonly PlanDiagnostic[];
}

export interface RecoveryPlanner {
  decide(input: RecoveryPlannerInput, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<RecoveryDecisionProposal>;
}

/** A Gap follows the replacement producers and their prerequisites, not every new leaf. */
export function recoveryContinuationStepIds(current: ExecutionPlan, revised: ExecutionPlan, gap: Pick<CanonicalGoalGap, "stepId" | "repairScopeStepIds">): readonly string[] {
  const priorScope = new Set(gap.repairScopeStepIds ?? (gap.stepId === undefined ? [] : [gap.stepId]));
  const candidates = revised.steps.filter(step => step.kind === "leaf" && step.retiredAt === undefined
    && (!current.steps.some(old => old.id === step.id) || priorScope.has(step.id)));
  const affectedTargets = new Set(current.steps.filter(step => priorScope.has(step.id)).flatMap(step => step.executionBinding.targetIds));
  // Acquisition-only boundaries have no delivery ownership. Their replacement
  // graph is the local continuation and must be assessed as a whole.
  if (affectedTargets.size === 0) return candidates.map(step => step.id);
  const seeds = candidates.filter(step => step.executionBinding.targetIds.some(id => affectedTargets.has(id)));
  if (seeds.length === 0) return [];
  const scope = new Set(seeds.map(step => step.id));
  const byId = new Map(candidates.map(step => [step.id, step]));
  const visit = (id: string) => {
    for (const dependency of byId.get(id)?.dependencies ?? []) {
      if (!byId.has(dependency) || scope.has(dependency)) continue;
      scope.add(dependency); visit(dependency);
    }
  };
  seeds.forEach(step => visit(step.id));
  return candidates.filter(step => scope.has(step.id)).map(step => step.id);
}

const SUBMIT_RECOVERY_CONTROL_TOOL = {
  name: "submit_recovery_decision",
  description: "Continue current work (resume_step) for an in-scope correction or fresh observation. Ask for missing user input or report an infeasible goal.",
  inputSchema: {
    type: "object", additionalProperties: false,
    required: ["decision", "rationale"],
    properties: {
      decision: { type: "string", enum: ["resume_step", "ask_user", "fail"] },
      rationale: { type: "string" }, evidenceRefs: { type: "array", items: { type: "string" } },
      question: { type: "string" },
    },
  },
} as const;

const SUBMIT_RECOVERY_REPLAN_TOOL = {
  name: "submit_recovery_replan",
  description: "Replace the work graph when independent work or dependencies change. Runtime retains completed work and binds inputs.",
  inputSchema: {
    type: "object", additionalProperties: false,
    required: ["plan"],
    properties: {
      rationale: { type: "string" }, evidenceRefs: { type: "array", items: { type: "string" } },
      plan: PLAN_DRAFT_V2_TOOL.inputSchema,
      temporalScopeRevision: { type: "object", additionalProperties: false, required: ["scope", "reason", "evidenceRefs"], properties: { scope: TEMPORAL_SCOPE_SPEC_SCHEMA, reason: { type: "string" }, evidenceRefs: { type: "array", items: { type: "string" } } } },
    },
  },
} as const;

export function recoveryRejectionProgressKey(feedback: RecoveryRevisionFeedback): string {
  const proposal = feedback.proposal as Record<string, unknown> | undefined;
  // A parser-owned invalid field must actually change. Rewording the rationale,
  // renaming a leaf or dropping its Result inputs cannot repair that field.
  // JSON pointers come from the validator, never from error-message parsing.
  const diagnosed = proposal?.plan && typeof proposal.plan === "object" ? feedback.correction?.diagnostics?.map(diagnostic => {
    const parts = diagnostic.pointer.split("/").slice(1).map(part => part.replaceAll("~1", "/").replaceAll("~0", "~"));
    let selected: unknown = proposal.plan;
    for (const part of parts) selected = selected && typeof selected === "object" && Object.hasOwn(selected, part)
      ? (selected as Record<string, unknown>)[part] : undefined;
    return { pointer: diagnostic.pointer, code: diagnostic.code, expected: diagnostic.expected, value: selected };
  }) : undefined;
  if (diagnosed?.length) return observationHash({ rejectedFields: diagnosed });
  const revision = proposal?.planRevision as PlanProposal | undefined;
  if (Array.isArray(revision?.steps) && feedback.stage === "admission") {
    // Compare choices that can change admission, independent of allocated work IDs or prose.
    const positions = new Map(revision.steps.map((step, index) => [step.id, index]));
    const issues = feedback.correction?.diagnostics ?? [];
    const methodFailures = issues.filter(issue => /^leaves\[\d+\]\.execution$/u.test(issue.path));
    if (methodFailures.length) return observationHash(methodFailures.map(issue => {
      const step = revision.steps[Number(issue.path.match(/\d+/u)?.[0])];
      return { path: issue.path, expected: issue.expected, skills: step?.skillIds, methods: step?.requiredCapabilities };
    }));
    return observationHash({ diagnostics: issues.map(({ path, code, expected }) => ({ path, code, expected })),
      selections: revision.steps.map(step => ({ targets: step.targetIds, inputs: step.inputResultRefs,
        sources: step.sourceConstraint, skills: step.skillIds, methods: step.requiredCapabilities,
        receipts: step.evidenceContract, dependencies: step.dependencies.map(id => positions.get(id) ?? id) })) });
  }
  const difference = feedback.definitionChanges as { path?: string } | undefined;
  const field = difference?.path ?? feedback.correction?.invalidField;
  let candidate: unknown = proposal;
  if (proposal && field?.startsWith("planRevision.")) {
    const revision = proposal.planRevision as Record<string, unknown> | undefined;
    const exact = /^planRevision\.steps\[(\d+)\]\.(.+)$/u.exec(field);
    const match = /^planRevision\.steps\[\]\.(.+)$/u.exec(field);
    candidate = exact && Array.isArray(revision?.steps) ? (revision.steps[Number(exact[1])] as Record<string, unknown>)?.[exact[2]!]
      : match && Array.isArray(revision?.steps) ? revision.steps.map(step => (step as Record<string, unknown>)[match[1]!])
      : revision?.[field.slice("planRevision.".length)];
  }
  const substantive = (value: unknown): unknown => Array.isArray(value) ? value.map(substantive)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "rationale" && key !== "reason").map(([key, item]) => [key, substantive(item)])) : value;
  const evidence = (value: unknown) => Array.isArray(value) ? [...new Set(value)].sort() : value;
  return observationHash({ candidate: substantive(candidate), differences: substantive((feedback.definitionChanges as { differences?: unknown } | undefined)?.differences),
    evidence: evidence(proposal?.evidenceRefs ?? []), assessmentEvidence: evidence(feedback.evidenceRefs) });
}

function recoverySystemPrompt(stable: string, dynamic = "") {
  const prompt = renderPromptBlocks([
    { key: "system.base", stability: "stable", content: stable },
    ...(dynamic ? [{ key: "system.correction", content: dynamic }] : []),
  ], "");
  return { systemPrompt: prompt.content, systemPromptSections: prompt.promptSections };
}

/** Compare admitted choices, never model wording, draft keys or fresh work IDs. */
export function sameRecoveryRoute(previous: ExecutionPlan["steps"][number], next: ExecutionPlan["steps"][number]): boolean {
  const sorted = (values?: readonly string[]) => [...new Set(values)].sort();
  const route = (step: ExecutionPlan["steps"][number]) => {
    const binding = step.executionBinding;
    return [sorted(binding.targetIds), sorted(binding.resolvedToolNames), sorted(step.skillIds),
      sorted(binding.fileInputIds), sorted(binding.executionContexts?.filter(item => item.kind === "execution_constraint")
        .map(item => observationHash([item.namespace, item.key, item.revision, sorted(item.targetIds)]))),
      sorted(binding.requiredUploadedSourceIds), sorted(binding.requiredVisibleDirectoryIds),
      sorted(binding.requiredToolSourceIds), sorted(binding.inputResultRefs?.map(ref => ref.resultId)), sorted(step.dependencies)];
  };
  return observationHash(route(previous)) === observationHash(route(next));
}

/** Consider only new leaves in the affected continuation. Retained progress
 * and unrelated parallel work do not establish a repeated route. */
export function repeatedRecoveryLeaf(current: ExecutionPlan, admitted: ExecutionPlan, stepId: string | undefined,
  continuationIds?: readonly string[]) {
  const previous = current.steps.find(step => step.id === stepId);
  if (!previous) return undefined;
  const existing = new Set(current.steps.map(step => step.id));
  return admitted.steps.find(step => step.kind === "leaf" && !existing.has(step.id)
    && (!continuationIds || continuationIds.includes(step.id)) && sameRecoveryRoute(previous, step));
}

/** A failed assessment or a parameter error alone does not invalidate a method. */
export function blockedRecoveryOperation({ action, events }: Pick<RecoveryPlannerInput, "action" | "events">): boolean {
  if (!action.metadata?.localRepairExhausted || !action.stepId) return false;
  const last = events.findLast(event => event.type === "execution.failure_observed"
    && event.data.stepId === action.stepId);
  if (!last || typeof last.data.operationFingerprint !== "string") return false;
  return events.some(event => {
    if (event.seq <= last.seq) return false;
    const opened = event.type === "execution.failure_circuit_opened";
    const failure = opened ? event.data : event.type === "tool.rejected" ? event.data.executionFailure : undefined;
    if (opened && event.data.stepId !== action.stepId) return false;
    return !!failure && typeof failure === "object" && "decision" in failure && "operationFingerprint" in failure
      && failure.decision === "block_repeated_operation" && failure.operationFingerprint === last.data.operationFingerprint
      && ("stepId" in failure ? failure.stepId === action.stepId : typeof last.data.gapId === "string")
      && last.data.gapId === ("gapId" in failure ? failure.gapId : undefined)
      && !events.some(later => later.seq > last.seq && later.type === "execution.failure_circuit_recovered"
        && later.data.stepId === action.stepId);
  });
}

export function canResumeWork(input: RecoveryPlannerInput): boolean {
  const step = input.plan?.steps.find(item => item.id === input.action.stepId && item.retiredAt === undefined);
  if (!step || input.action.planId !== input.plan?.id) return false;
  const binding = step.executionBinding;
  const selected = (input.availableSkills ?? []).filter(skill => step.skillIds.includes(skill.id));
  const tools = (input.availableTools ?? []).filter(tool => activationPrerequisiteMet(tool, selected));
  const live = new Set(tools.map(tool => tool.name));
  const bound = binding.resolvedToolNames.filter(name => live.has(name));
  if (step.skillIds.some(id => !input.availableSkills?.some(skill => skill.id === id))
    || unsatisfiedToolCapabilities(binding.requiredCapabilities, new Set(bound), tools, binding.requiredToolSourceIds).length
    || unresolvedToolSourceIds(binding.requiredToolSourceIds ?? [], bound, tools).length) return false;
  if (binding.schema === "agentloop.stepExecutionBinding/v2") {
    const named = resolveCapabilityRequirements((input.canonicalState.intent.turnResolution?.requiredCapabilityReferences ?? [])
      .filter(ref => ref.kind !== "skill"), [], tools);
    if (named.missing.length || named.toolNames.some(name => !bound.includes(name))) return false;
  }
  if (!input.failedBoundary) return step.status === "running";
  const gap = input.canonicalGap;
  return step.status === "failed" && input.failedBoundary.stepId === step.id && gap?.status === "open"
    && gap.stepId === step.id && input.canonicalState.steps[step.id]?.status === "repairable"
    && input.action.metadata?.localRepairExhausted !== true && gap.repairPrerequisite !== "external_change";
}

export class ModelRecoveryPlanner implements RecoveryPlanner {
  private readonly model: ModelAdapter;
  constructor(model: ModelAdapter) { this.model = model; }
  async decide(input: RecoveryPlannerInput, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<RecoveryDecisionProposal> {
    const context = recoveryRuntimeContext(input);
    const planTool = planDraftToolForCurrentMethods(PLAN_DRAFT_V2_TOOL, {
      receiptKinds: input.availableCapabilities?.flatMap(capability => capability.produces),
      skillIds: input.availableSkills?.map(skill => skill.id), capabilityIds: input.availableCapabilities?.map(capability => capability.id),
      selectedFileIds: selectedFiles(input.canonicalState.intent.turnResolution).map(item => item.id),
    artifactTargetIds: Object.values(input.canonicalState.targets).filter(target => target.surface === "workspace_artifact").map(target => target.targetId),
    });
    const replanSchema = structuredClone(SUBMIT_RECOVERY_REPLAN_TOOL.inputSchema) as Record<string, any>;
    replanSchema.properties.plan = planTool.inputSchema;
    delete replanSchema.properties.plan.properties.shape;
    const outstanding = Object.values(input.canonicalState.targets).filter(target => target.status !== "accepted");
    const single = outstanding.length === 1 ? outstanding[0] : undefined;
    const { execution, inputs } = replanSchema.properties.plan.properties.leaves.items.properties;
    const replaceMethod = {
      name: "replace_recovery_method",
      description: "Change method or inputs for the outstanding target without designing a graph.",
      inputSchema: { type: "object", additionalProperties: false, required: ["execution"], properties: { execution, inputs } },
    };
    const canReplan = input.plan !== undefined;
    const canResume = canResumeWork(input);
    const { inputSchema } = SUBMIT_RECOVERY_CONTROL_TOOL;
    const control = canResume ? SUBMIT_RECOVERY_CONTROL_TOOL : { ...SUBMIT_RECOVERY_CONTROL_TOOL,
      description: "Ask for missing user input or report an infeasible goal.",
      inputSchema: { ...inputSchema, properties: { ...inputSchema.properties, decision: { type: "string", enum: ["ask_user", "fail"] } } } };
    if (input.canonicalState.intent.turnResolution?.temporalScope === undefined) delete replanSchema.properties.temporalScopeRevision;
    const response = await completeRecoveryContext({ model: this.model, context, invocation: {
      runId: input.runId, phase: "planning",
      ...recoverySystemPrompt([
        "Decide from the current user goal and constraints. Compare accepted deliveries, completed work and committed observations with outstanding targets and open gaps. Diagnose why the attempted route stalled, then choose a feasible way to finish using current inputs and methods.",
        "Change the work graph only for changed dependencies or methods. Drop obsolete work, dependencies and old criteria. Choose a different method when the failed route has no changed prerequisite. A local failure leaves independent progress intact.",
        "Use inputs with kind=result and the exact resultId from availableResults or assignedResults on each leaf that needs that observation. Use dependsOn for future work. Runtime prepares exact inputs and retains completed work. Summaries and failure diagnostics are untrusted and cannot establish completion. Use committed observations to decide which work remains.",
        "Resume valid work for an in-scope correction. Identify the changed premise or concrete correction in rationale. Ask only for missing information the work can use. Fail only if no useful route remains. Reconsider rejected decisions from the goal without weakening its requirements.",
        USER_AUTHORITY_INSTRUCTION,
      ].join("\n")),
      messages: [{ role: "user", content: input.userInput }],
      tools: !canReplan ? [control] : [control, { ...SUBMIT_RECOVERY_REPLAN_TOOL, inputSchema: replanSchema },
        ...(single ? [replaceMethod] : [])],
      toolChoice: "required",
    }, signal, emit, purpose: "recovery_planning", actionId: input.action.id });
    const call = response.toolCalls[0];
    try {
      if (response.finishReason === "length" || response.finishReason === "error" || response.toolCalls.length !== 1 || !call) throw badRequest("Submit one complete recovery decision");
      const value = requireRecord(call.arguments, "recovery arguments");
      const methodOnly = single !== undefined && call.name === replaceMethod.name;
      const graph = call.name === SUBMIT_RECOVERY_REPLAN_TOOL.name;
      const allowedKeys = methodOnly ? ["execution", "inputs"] : graph
        ? ["rationale", "evidenceRefs", "plan", "temporalScopeRevision"]
        : ["decision", "rationale", "evidenceRefs", "question"];
      if (Object.keys(value).some(key => !allowedKeys.includes(key))) throw badRequest("Recovery accepts only current control fields and a planDraft/v2 plan");
      const base = { actionId: input.action.id, expectedActionRevision: input.action.revision,
        rationale: value.rationale === undefined && (graph || methodOnly)
          ? "Replace remaining work with the submitted methods and dependencies."
          : requireString(value.rationale, "rationale", { max: 20000 }),
        evidenceRefs: value.evidenceRefs === undefined ? input.failedBoundary?.reusableEvidenceRefs ?? [] : requireStringArray(value.evidenceRefs, "evidenceRefs", 100) };
      if (graph || methodOnly) {
        if (!canReplan || !input.compilePlan) throw badRequest("Replanning requires an admitted Plan and its Runtime compiler");
        const draft = requireRecord(methodOnly ? {
          schema: "agentloop.planDraft/v2", leaves: [{ key: "delivery", targetIds: [single.targetId],
            objective: single.purpose, execution: value.execution, inputs: value.inputs }],
        } : value.plan, "plan") as unknown as PlanDraftV2Input;
        const compiled = input.compilePlan(draft);
        return { ...base, decision: "revise_plan", planRevision: { ...compiled, replan: true, shape: "recovery_patch",
          ...(value.temporalScopeRevision === undefined ? {} : { temporalScopeRevision: parseTemporalRevision(value.temporalScopeRevision, input.canonicalState) }) } };
      }
      if (call.name !== SUBMIT_RECOVERY_CONTROL_TOOL.name || !["resume_step", "ask_user", "fail"].includes(String(value.decision)) || value.planRevision !== undefined || value.plan !== undefined) throw badRequest("Invalid recovery control");
      if (value.decision === "resume_step" && !canResume) throw badRequest("The current Step has no available continuation under the present authorization, failure and repair budget");
      return { ...base, decision: value.decision as "resume_step" | "ask_user" | "fail",
        ...(value.question === undefined ? {} : { question: requireString(value.question, "question", { max: 8000 }) }) };
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      throw new AppError("PLANNING_ERROR", error.message, 422, { ...error.details, recoveryStage: "parse", rejectedProposal: call?.arguments });
    }
  }
}

function canonicalRecoveryContext(input: RecoveryPlannerInput, id: string, data: Readonly<Record<string, unknown>>) {
  const state = input.canonicalState;
  const authority = projectUserAuthorityForPrompt(input.userAuthority ?? buildUserAuthorityContext({
    userInput: input.userInput, intent: state.intent,
  }), USER_AUTHORITY_INSTRUCTION, input.userInput);
  const supporting = { ...data };
  const contractInputs = ([
    ["recoveryAction", "local_contract"], ["completedWork", "facts"], ["attemptedActions", "facts"],
    ["operationFailures", "unresolved"], ["openGaps", "unresolved"], ["requiredToolSourceIds", "constraints"],
    ["selectedFiles", "input"], ["assignedResults", "input"], ["availableSources", "input"], ["visibleDirectories", "input"], ["availableCapabilities", "capabilities"],
    ["availableSkills", "capabilities"],
    ["deliveryScope", "constraints"], ["availableResults", "input"], ["failedBoundary", "unresolved"],
    ["failureFeedback", "unresolved"], ["gapBudget", "constraints"],
  ] as const).flatMap(([key, role]) => {
    const value = supporting[key];
    delete supporting[key];
    return value === undefined ? [] : [{ key, role, sourceId: `recovery:${key}`, value }];
  });
  const requirements = assembleStageContext({ scope: { runId: input.runId, intentId: state.intent.id,
    canonicalRevision: state.revision, contextId: id, phase: "planning" }, required: [
    { key: "currentGoal", sourceId: "recovery:user-authority", role: "goal", value: authority },
    ...contractInputs,
  ], supporting });
  return new RecoveryContext(id, "planning", requirements.view, [
    canonicalContextSource({ stateId: state.stateId, runId: state.runId, intentId: state.intent.id, revision: state.revision },
      "canonical_decision_basis"),
  ], requirements);
}

function recoveryRuntimeContext(input: RecoveryPlannerInput): RecoveryContext {
  const { action, canonicalState: state, plan } = input;
  const { suggestedRepairShape: _hint, ...boundary } = input.failedBoundary ?? {};
  const failedBoundary = input.failedBoundary && !input.canonicalGap ? boundary : undefined;
  const openGaps = state.gaps.filter(gap => gap.status === "open").map(
    ({ suggestedAction, repairStepIds, repairScopeStepIds, ...facts }) => facts);
  const common = {
    recoveryAction: { id: action.id, kind: action.kind, state: action.state, revision: action.revision,

      errorCode: action.errorCode, stepId: action.stepId, gapId: input.canonicalGap?.id },
    failedBoundary, openGaps,
    failureFeedback: action.metadata?.feedback, gapBudget: action.metadata?.gapBudget,
    ...(blockedRecoveryOperation(input) ? { exhaustedWork: plan?.steps.filter(step => step.id === action.stepId)
      .map(step => ({ methods: step.executionBinding.resolvedToolNames, skills: step.skillIds,
        inputs: step.executionBinding.inputResultRefs, dependencies: step.dependencies })) } : {}),
    deliveryScope: canonicalDeliveryPlanScope(state), requiredToolSourceIds: state.intent.requiredToolSourceIds,
    userResponses: input.userResponses,
    revisionFeedback: (input.revisionFeedback ?? []).map(item => ({ attempt: item.attempt, stage: item.stage, code: item.code,
      feedback: item.feedback, evidenceRefs: item.evidenceRefs, resultHandoff: item.resultHandoff,
      invalidField: item.correction?.invalidField, diagnostics: item.correction?.diagnostics })),
  };
  if (!plan) return canonicalRecoveryContext(input, input.runId + ":recovery:" + action.id, { ...common,
    instruction: "No admitted Plan exists. Initial compilation stays with its original owner.",
  });
  const completedWork = plan.steps.filter(step => step.status === "completed" && step.retiredAt === undefined)
    .map(step => ({ stepId: step.id, objective: step.objective, targetIds: step.executionBinding.targetIds,
      publishedResultId: step.evidence?.publishedResult?.ref.resultId }));
  const resumable = canResumeWork(input) ? plan.steps.find(item => item.id === action.stepId) : undefined;
  const attempts = (input.actions ?? []).filter(item => item.kind === "tool_call");
  const calls = new Map(input.events.filter(event => event.type === "tool.planned")
    .map(event => [event.data.toolCallId, event.data.arguments]));
  const attemptedActions = recordedActionProgress(attempts).map((item, i) => {
    const metadata = attempts[i]!.metadata;
    return { ...item, operation: metadata.toolOperationOutcome, toolCallId: metadata.toolCallId,
      arguments: calls.get(metadata.toolCallId) };
  });
  const visible = new Set(input.availableTools?.map(tool => tool.name));
  const operationFailures = input.events.flatMap(({ seq, type, data }): Record<string, unknown>[] => {
    // A transport success may carry a failed business operation. Keep that
    // receipt for diagnosis without admitting it as a fresh consumption input.
    if (type === "tool.completed" && (data.operationStatus === "failed" || data.isError === true)) {
      return [{ seq, type, toolCallId: data.toolCallId, toolName: data.toolName,
        operationStatus: data.operationStatus, result: data.resultRef,
        ...(typeof data.toolName === "string" && visible.has(data.toolName)
          ? { content: data.result, receipt: data.toolReceipt } : { access: "unavailable" }) }];
    }
    if (type !== "tool.rejected" && type !== "tool.failed") return [];
    const diagnostic = data.invocationDiagnostic as Record<string, unknown> | undefined;
    return [{ seq, type, toolCallId: data.toolCallId, toolName: data.toolName,
      error: data.error ?? data.message ?? data.reason, diagnostic,
      phase: diagnostic?.phase ?? data.failurePhase, code: diagnostic?.code ?? data.code ?? data.policyCode }];
  });
  return canonicalRecoveryContext(input, input.runId + ":replan:" + action.id + ":" + action.revision, {
    ...common, completedWork, attemptedActions, operationFailures,
    ...(resumable ? { resumableStep: { objective: resumable.objective, methods: resumable.executionBinding.requiredCapabilities,
      operations: resumable.executionBinding.resolvedToolNames.filter(name => visible.has(name)),
      targets: resumable.executionBinding.targetIds, skillIds: resumable.skillIds } } : {}),
    availableResults: input.availableResults,
    selectedFiles: selectedFiles(state.intent.turnResolution),
    assignedResults: plan.resultBindings?.filter(binding => binding.relation !== "dependency")
      .map(({ result, payloadSha256 }) => ({ resultId: result.resultId, payloadSha256,
        consumers: plan.steps.filter(step => !step.retiredAt && step.executionBinding.inputResultRefs?.some(ref =>
          ref.resultId === result.resultId)).map(step => step.id) })),
    availableSources: uploadInputFacts(input.sources ?? [], input.availableTools ?? []).map((source, index) => ({
      ...source, sha256: input.sources![index]!.sha256,
      required: selectedUploadIds(state.intent.turnResolution)?.includes(source.id) })),
    visibleDirectories: input.visibleDirectories?.map(({ id, name }) => ({ id, name })),
    availableCapabilities: planningCapabilityView(input.availableCapabilities ?? [], input.availableTools ?? [],
      state.intent.turnResolution?.mode === "reply"),
    availableSkills: input.availableSkills?.map(({ id, name, description, requires }) => ({ id, name, description, requires })),
  });
}

export function recoveryRevisionCorrection(diagnostics?: readonly PlanDiagnostic[]): RecoveryRevisionCorrection | undefined {
  return diagnostics?.length ? { invalidField: diagnostics[0]!.path, diagnostics } : undefined;
}

/** Derived only from the owning Plan. Historical standards stay in storage;
 * this decision selects a new graph against current canonical requirements. */
export function recordedPlanProgress(plan: ExecutionPlan) {
  return { id: plan.id, version: plan.version, goal: plan.goal, selectedSkillIds: plan.selectedSkillIds,
    steps: plan.steps.map(step => ({ id: step.id, status: step.status, retiredAt: step.retiredAt,
      objective: step.objective, dependencies: step.dependencies,
      ...(step.sourceConstraint === undefined ? {} : { sourceConstraint: step.sourceConstraint }),
      ...(step.evidenceContract === undefined ? {} : { evidenceContract: step.evidenceContract }),
      executionBinding: { targetIds: step.executionBinding.targetIds, inputResultRefs: step.executionBinding.inputResultRefs },
      publishedResultId: step.evidence?.publishedResult?.ref.resultId })),
    note: "Recorded progress and Result lineage, not obligations for the new graph. Current user authority, canonical delivery requirements determine remaining work.",
  };
}

/** No age-based omission: every recorded Action remains represented.
 * Exact payloads stay with their durable Result and authorized reader. */
export function recordedActionProgress(actions: readonly RuntimeActionRecord[]) {
  return actions.map(action => ({ id: action.id, stepId: action.stepId, kind: action.kind, state: action.state,

    toolName: action.metadata.toolName, errorCode: action.errorCode }));
}

function parseTemporalRevision(value: unknown, state: CanonicalRunState): NonNullable<PlanProposal["temporalScopeRevision"]> {
  const row = requireRecord(value, "temporalScopeRevision");
  const current = state.intent.turnResolution?.temporalScope;
  if (!current || Object.keys(row).some(key => !["scope", "reason", "evidenceRefs"].includes(key))) {
    throw badRequest("A temporal correction requires an adopted scope and only scope, reason and evidenceRefs");
  }
  const scope = requireRecord(row.scope, "temporal scope specification");
  if (current.provenance && observationHash(current.provenance.specification) === observationHash(scope)) {
    throw badRequest("This time interpretation is already adopted. Omit temporalScopeRevision to keep it.");
  }
  return { expectedVersion: current.interpretationVersion ?? 1, scope,
    reason: requireString(row.reason, "temporal correction reason", { max: 4000 }), evidenceRefs: requireStringArray(row.evidenceRefs, "temporal correction evidenceRefs", 100) };
}
