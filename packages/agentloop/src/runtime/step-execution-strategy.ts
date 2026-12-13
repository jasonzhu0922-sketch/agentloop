import { projectEvidenceDecisionForPrompt } from "./evidence-decision-projection.ts";
import type { AgentLoopToolEvidence, ModelToolDefinition } from "./contracts.ts";
import type { CurrentDecisionViewProjection } from "./current-decision-view.ts";
import type { StepSemanticFrame } from "./step-semantic-frame.ts";
import type { RuntimeStepArtifactRef, RuntimeStepEvidenceState } from "./tool-progress-policy.ts";

export interface StepExecutionInput {
  readonly modelStep: number;
  readonly maxSteps: number;
  readonly hardLimit: number;
  /** Prefer a completion candidate; this never narrows the Run-authorized catalog. */
  readonly convergenceOnly: boolean;
  readonly availableTools: readonly ModelToolDefinition[];
  readonly priorToolEvidence: readonly AgentLoopToolEvidence[];
  readonly stepEvidenceState?: RuntimeStepEvidenceState;
  /** Single Runtime-derived current-state projection for model visibility. */
  readonly currentDecisionView?: CurrentDecisionViewProjection;
  /** Context-only shared facts/judgments. Never used by tool selection or completion gates. */
  readonly workProductContext?: Readonly<Record<string, unknown>>;
  readonly stepSemanticFrame?: Pick<StepSemanticFrame, "completionBoundary" | "evidenceMode" | "phaseRole">;
}

export interface StepExecutionDecision {
  readonly schema: "agentloop.stepExecutionDecision/v2";
  readonly strategyId: string;
  readonly loopStepFrame: LoopStepFrame;
  readonly toolCatalog: ToolCatalogDecision;
  readonly promptProjection: PromptProjectionDecision;
  readonly trace: StepExecutionPolicyTrace;
}

export interface StepExecutionStrategy {
  readonly id: string;
  prepareModelStep(input: StepExecutionInput): StepExecutionDecision;
}

export interface LoopStepPolicy {
  readonly id: string;
  buildFrame(input: LoopStepFrameInput): LoopStepFrame;
}

export interface ToolExposurePolicy {
  readonly id: string;
  selectTools(input: StepExecutionInput): ToolCatalogDecision;
}

export interface PromptProjectionPolicy {
  readonly id: string;
  buildProjection(input: StepExecutionInput, toolCatalog: ToolCatalogDecision): PromptProjectionDecision;
}

export interface LoopStepFrameInput extends StepExecutionInput {
  readonly toolCatalog: ToolCatalogDecision;
  readonly promptProjection: PromptProjectionDecision;
}

export interface LoopStepFrame {
  readonly schema: "agentloop.loopStepFrame/v2";
  readonly mode: "current_to_next" | "terminal_candidate";
  readonly modelStep: number;
  readonly limits: {
    readonly primaryMaxSteps: number;
    readonly hardLimit: number;
    readonly remainingIncludingCurrent: number;
  };
  readonly currentPlanStepBoundary?: {
    readonly phaseRole?: StepSemanticFrame["phaseRole"];
    readonly evidenceMode: StepSemanticFrame["evidenceMode"];
    readonly completionBoundary: readonly string[];
  };
  readonly priorEvidence: {
    readonly toolCallCount: number;
    readonly successfulToolCallCount: number;
    readonly failedToolCallCount: number;
    readonly succeededOperationCount?: number;
    readonly failedOperationCount?: number;
    readonly unknownOperationCount?: number;
    readonly recentToolNames: readonly string[];
  };
  readonly currentEvidenceState?: CompactLoopEvidenceState;
  readonly workProductContext?: Readonly<Record<string, unknown>>;
  readonly currentDecisionView?: CurrentDecisionViewProjection;
  readonly currentStage: {
    /** Advisory workflow phase; independent of budget convergence and authorization. */
    readonly phase?: "execution" | "candidate_preparation";
    readonly objective: string;
    readonly toolUsePolicy: string;
    readonly availableToolCount: number;
  };
  readonly nextStage?: {
    readonly trigger: string;
    readonly objective: string;
  };
  readonly handoffContract: {
    readonly reusableOutputPolicy: string;
    readonly forbiddenMoves: readonly string[];
  };
  readonly toolCatalog?: LoopStepToolCatalogFrame;
  readonly projectionIntent?: PromptProjectionDecision;
}

const FILE_SUBMISSION_INSTRUCTIONS = {
  text: "Reply directly with the user-facing completion answer naming the registered files. Reuse these versions unless a concrete requirement needs further work.",
  control: "Submit the user-facing answer with submit_step_candidate alone. Reuse these registered versions unless a concrete requirement needs further work.",
  deliveries: "Submit the user-facing answer with submit_step_candidate alone, mapping targetIds to these registered artifactRefs in deliveries. Reuse these versions unless a concrete requirement needs further work.",
} as const;

/** Model-only view; the strategy decision retains its full public shape. */
export function projectLoopStepFrameForPrompt(decision: StepExecutionDecision, submission?: keyof typeof FILE_SUBMISSION_INSTRUCTIONS) {
  const { projectionIntent, currentStage, ...frame } = decision.loopStepFrame;
  const { toolUsePolicy, ...stage } = currentStage;
  const view = frame.currentDecisionView;
  const targets = view?.workProducts?.deliveryTargets ?? [];
  const registered = submission && view?.candidateReadiness.readyForAssessment && view.nextAction === "submit_completion_candidate"
    && targets.length > 0 && targets.every(target => target.registeredArtifactRef && target.bytes > 0);
  const projectedStage = view !== undefined && toolUsePolicy === view.instruction ? stage : currentStage;
  return {
    currentStage: {
      ...(registered ? {
        submission: FILE_SUBMISSION_INSTRUCTIONS[submission],
        registeredFiles: targets.map(target => ({ targetId: target.targetId, path: target.path, artifactRef: target.registeredArtifactRef })),
      } : {}),
      ...projectedStage,
    },
    ...frame,
    // ContextAssembler presents decision.promptProjection in its own block.
    // Custom strategies can supply a distinct frame policy; preserve it.
    ...(projectionIntent === undefined || JSON.stringify(projectionIntent) === JSON.stringify(decision.promptProjection)
      ? {}
      : { projectionIntent }),
  };
}

export interface CompactLoopEvidenceState {
  readonly evidenceDecision?: RuntimeStepEvidenceState["evidenceDecision"];
  readonly nextAction: RuntimeStepEvidenceState["nextAction"];
  readonly pendingComputation?: RuntimeStepEvidenceState["pendingComputation"];
  readonly requiredWorkflowAction?: RuntimeStepEvidenceState["requiredWorkflowAction"];
  readonly missingRequiredEvidenceKinds: readonly string[];
  readonly pendingCandidateEvidenceKinds: readonly string[];
  readonly missingToolEvidenceKinds: readonly string[];
  readonly workProduct: {
    readonly status: RuntimeStepEvidenceState["workProduct"]["status"];
    readonly expectedArtifactKind?: string;
    readonly deliverableArtifactPaths: readonly string[];
    readonly processArtifactPaths: readonly string[];
    readonly deliverableArtifacts: readonly CompactLoopArtifactRef[];
    readonly processArtifacts: readonly CompactLoopArtifactRef[];
  };
  readonly recentActionableDiagnostic: boolean;
  readonly recentPatchPreconditionFailure: boolean;
  readonly evidenceProducingToolNames: readonly string[];
  readonly exploratoryToolNames: readonly string[];
}

export interface CompactLoopArtifactRef {
  readonly path: string;
  readonly sourceTool: string;
  readonly toolCallId: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly artifactKind?: string;
  readonly acceptanceProfile?: string;
}

export interface ToolCatalogDecision {
  readonly schema: "agentloop.toolCatalogDecision/v2";
  readonly policyId: string;
  // The Run CapabilityGrant is the authorization boundary. A step policy
  // can recommend an order, but cannot make an authorized tool unavailable.
  readonly mode: "full" | "none";
  readonly availableToolNames: readonly string[];
  readonly preferredToolNames: readonly string[];
  readonly deprioritizedToolGroups: readonly DeprioritizedToolGroup[];
}

export interface DeprioritizedToolGroup {
  readonly group: string;
  readonly toolNames: readonly string[];
  readonly reason: string;
  readonly preferWhen: string;
}

export interface LoopStepToolCatalogFrame {
  readonly policyId: string;
  readonly mode: ToolCatalogDecision["mode"];
  readonly availableToolCount: number;
  readonly preferredToolCount: number;
  readonly deprioritizedToolGroups: readonly DeprioritizedToolGroup[];
}

export interface PromptProjectionDecision {
  readonly schema: "agentloop.promptProjectionPolicy/v1";
  readonly policyId: string;
  readonly mode: "default" | "action_aware" | "custom";
  readonly instruction: string;
  /** Let ContextAssembler expand nominal bounds when input budget allows. */
  readonly adaptive?: boolean;
  readonly largeToolResultProjectionCharacters?: number;
  readonly largeToolResultPreviewCharacters?: number;
}

export interface StepExecutionPolicyTrace {
  readonly schema: "agentloop.stepExecutionPolicyTrace/v1";
  readonly strategyId: string;
  readonly loopStepPolicyId: string;
  readonly toolExposurePolicyId: string;
  readonly promptProjectionPolicyId: string;
}

export class DefaultStepExecutionStrategy implements StepExecutionStrategy {
  readonly id: string;
  private readonly loopStepPolicy: LoopStepPolicy;
  private readonly toolExposurePolicy: ToolExposurePolicy;
  private readonly promptProjectionPolicy: PromptProjectionPolicy;

  constructor(options: {
    readonly id?: string;
    readonly loopStepPolicy?: LoopStepPolicy;
    readonly toolExposurePolicy?: ToolExposurePolicy;
    readonly promptProjectionPolicy?: PromptProjectionPolicy;
  } = {}) {
    this.id = options.id ?? "agentloop.defaultStepExecutionStrategy/v1";
    this.loopStepPolicy = options.loopStepPolicy ?? new DefaultLoopStepPolicy();
    // The Run CapabilityGrant is the authorization boundary. Do not turn a
    // next-action hint into a second, transient authorization boundary that
    // can reject a Tool the user already authorized for the Run.
    this.toolExposurePolicy = options.toolExposurePolicy ?? new FullCatalogToolExposurePolicy();
    this.promptProjectionPolicy = options.promptProjectionPolicy ?? new DefaultPromptProjectionPolicy();
  }

  prepareModelStep(input: StepExecutionInput): StepExecutionDecision {
    const toolCatalog = this.toolExposurePolicy.selectTools(input);
    const promptProjection = this.promptProjectionPolicy.buildProjection(input, toolCatalog);
    const loopStepFrame = this.loopStepPolicy.buildFrame({
      ...input,
      toolCatalog,
      promptProjection,
    });
    return {
      schema: "agentloop.stepExecutionDecision/v2",
      strategyId: this.id,
      loopStepFrame,
      toolCatalog,
      promptProjection,
      trace: {
        schema: "agentloop.stepExecutionPolicyTrace/v1",
        strategyId: this.id,
        loopStepPolicyId: this.loopStepPolicy.id,
        toolExposurePolicyId: this.toolExposurePolicy.id,
        promptProjectionPolicyId: this.promptProjectionPolicy.id,
      },
    };
  }
}

export class DefaultLoopStepPolicy implements LoopStepPolicy {
  readonly id = "agentloop.defaultLoopStepPolicy/v1";

  buildFrame(input: LoopStepFrameInput): LoopStepFrame {
    const priorSuccess = input.priorToolEvidence.filter((item) => !item.isError);
    const priorFailures = input.priorToolEvidence.filter((item) => item.isError);
    const operationStatuses = input.priorToolEvidence.map((item) =>
      item.operationStatus ?? (item.isError ? "failed" : "succeeded")
    );
    const mode = input.convergenceOnly || input.toolCatalog.mode === "none"
      ? "terminal_candidate"
      : "current_to_next";
    const candidatePreparation = input.currentDecisionView?.candidateReadiness.readyForAssessment === true
      && ["submit_completion_candidate", "revise_completion_candidate"].includes(input.currentDecisionView.nextAction);
    return {
      schema: "agentloop.loopStepFrame/v2",
      mode,
      modelStep: input.modelStep,
      limits: {
        primaryMaxSteps: input.maxSteps,
        hardLimit: input.hardLimit,
        remainingIncludingCurrent: Math.max(0, input.hardLimit - input.modelStep + 1),
      },
      currentPlanStepBoundary: input.stepSemanticFrame === undefined
        ? undefined
        : {
          phaseRole: input.stepSemanticFrame.phaseRole,
          evidenceMode: input.stepSemanticFrame.evidenceMode,
          completionBoundary: input.stepSemanticFrame.completionBoundary,
        },
      priorEvidence: {
        toolCallCount: input.priorToolEvidence.length,
        successfulToolCallCount: priorSuccess.length,
        failedToolCallCount: priorFailures.length,
        succeededOperationCount: operationStatuses.filter((status) => status === "succeeded").length,
        failedOperationCount: operationStatuses.filter((status) => status === "failed").length,
        unknownOperationCount: operationStatuses.filter((status) => status === "unknown").length,
        recentToolNames: [...new Set(input.priorToolEvidence.slice(-6).map((item) => item.toolName))],
      },
      ...(input.currentDecisionView === undefined
        ? {
          ...(input.workProductContext === undefined ? {} : { workProductContext: input.workProductContext }),
          ...(input.workProductContext !== undefined || input.stepEvidenceState === undefined
            ? {}
            : { currentEvidenceState: compactLoopEvidenceState(input.stepEvidenceState) }),
        }
        : { currentDecisionView: input.currentDecisionView }),
      currentStage: {
        phase: candidatePreparation ? "candidate_preparation" : "execution",
        objective: candidatePreparation
          ? "Prepare the current Step's user-facing completion candidate from authorized sources and current results for independent semantic Assessment."
          : loopCurrentStageObjective(mode, input.priorToolEvidence.length),
        toolUsePolicy: candidatePreparation
          ? "Current assessment prerequisites are satisfied. Compare the requested scope, authorized source content and current work product, then submit a truthful completion candidate. An unverified declaration stays unverified. If this comparison reveals a concrete missing fact or defect, use the Run-authorized tools to address that gap and consume the result before submitting. Execution success and physical acceptance do not approve the candidate or commit delivery."
          : input.convergenceOnly
          ? "Prefer a completion candidate from existing evidence. The Run-authorized catalog remains available for a bounded read or required missing evidence; consume its results before completing."
          : input.currentDecisionView !== undefined
            ? input.currentDecisionView.instruction
          : input.workProductContext !== undefined
            ? "Use workProductContext observations and explicitly attributed judgments to choose a useful next action; it neither certifies delivery nor imposes a unique next tool."
          : input.stepEvidenceState !== undefined
            ? input.stepEvidenceState.instruction
          : input.priorToolEvidence.length === 0
            ? "If tools are needed, choose one bounded batch that advances the current Plan step evidence boundary."
            : "Inspect reusable prior evidence first; call tools only for missing, stale, unresolved conflicts, or explicitly refreshed facts. A successful scope-matched current-stage result resolves a conflict for this stage; do not call tools solely to reconcile prior evidence.",
        availableToolCount: input.toolCatalog.availableToolNames.length,
      },
      ...(mode === "terminal_candidate"
        ? {}
        : {
          nextStage: {
            trigger: "after the current model step's tool results or completion candidate are committed",
            objective:
              "Consume the current stage's reusable evidence and either complete the current Plan step or request one targeted missing-evidence batch.",
          },
        }),
      handoffContract: {
        reusableOutputPolicy:
          "Name durable tool evidence, source summaries, artifact refs, caveats, and missing facts so the next loop step does not rediscover them. During execution prefer direct tool calls with complete arguments; expand the final delivery to the user's requested detail. Historical assistant statements are not a style example or confirmed facts.",
        forbiddenMoves: [
          "do not repeat a successful prior tool call for the same fact set",
          "do not request one obvious missing fact per model step when the same source family can provide the batch now",
          "do not summarize completion before the current Plan step evidence boundary is satisfied",
        ],
      },
      toolCatalog: {
        policyId: input.toolCatalog.policyId,
        mode: input.toolCatalog.mode,
        availableToolCount: input.toolCatalog.availableToolNames.length,
        preferredToolCount: input.toolCatalog.preferredToolNames.length,
        deprioritizedToolGroups: input.toolCatalog.deprioritizedToolGroups,
      },
      projectionIntent: input.promptProjection,
    };
  }
}

export class DefaultToolExposurePolicy implements ToolExposurePolicy {
  readonly id = "agentloop.defaultToolExposurePolicy/v1";

  selectTools(input: StepExecutionInput): ToolCatalogDecision {
    const availableToolNames = input.availableTools.map((tool) => tool.name);
    if (input.convergenceOnly) {
      return fullToolCatalog(this.id, availableToolNames);
    }
    if (input.stepEvidenceState === undefined) {
      return fullToolCatalog(this.id, availableToolNames);
    }
    const selected = activeToolNamesForEvidenceState(input.stepEvidenceState, availableToolNames, input.priorToolEvidence);
    if (selected === undefined) {
      return fullToolCatalog(this.id, availableToolNames);
    }
    const preferredToolNames = selected.filter((name) => availableToolNames.includes(name));
    if (preferredToolNames.length === 0 && input.stepEvidenceState.nextAction !== "submit_completion_candidate") {
      return fullToolCatalog(this.id, availableToolNames);
    }
    const deprioritizedToolNames = availableToolNames.filter((name) => !preferredToolNames.includes(name));
    return {
      schema: "agentloop.toolCatalogDecision/v2",
      policyId: this.id,
      mode: "full",
      availableToolNames,
      preferredToolNames,
      deprioritizedToolGroups: deprioritizedToolGroups({
        deprioritizedToolNames,
        state: input.stepEvidenceState,
        reason: `current nextAction is ${input.currentDecisionView?.nextAction ?? input.stepEvidenceState.nextAction}`,
        preferWhen: unlockWhenForEvidenceState(input.stepEvidenceState),
      }),
    };
  }
}

export class DefaultPromptProjectionPolicy implements PromptProjectionPolicy {
  readonly id = "agentloop.defaultPromptProjectionPolicy/v1";
  private readonly diagnosticProjectionCharacters: number;
  private readonly diagnosticPreviewCharacters: number;
  private readonly terminalProjectionCharacters: number;
  private readonly terminalPreviewCharacters: number;

  constructor(options: {
    readonly diagnosticProjectionCharacters?: number;
    readonly diagnosticPreviewCharacters?: number;
    readonly terminalProjectionCharacters?: number;
    readonly terminalPreviewCharacters?: number;
  } = {}) {
    this.diagnosticProjectionCharacters = options.diagnosticProjectionCharacters ?? 12_000;
    this.diagnosticPreviewCharacters = options.diagnosticPreviewCharacters ?? 3_000;
    this.terminalProjectionCharacters = options.terminalProjectionCharacters ?? 8_192;
    this.terminalPreviewCharacters = options.terminalPreviewCharacters ?? 2_400;
    validateProjectionThresholds(this.diagnosticProjectionCharacters, this.diagnosticPreviewCharacters, "diagnostic");
    validateProjectionThresholds(this.terminalProjectionCharacters, this.terminalPreviewCharacters, "terminal");
  }

  buildProjection(input: StepExecutionInput, _toolCatalog: ToolCatalogDecision): PromptProjectionDecision {
    const thresholds = projectionThresholds(input.stepEvidenceState, {
      diagnosticProjectionCharacters: this.diagnosticProjectionCharacters,
      diagnosticPreviewCharacters: this.diagnosticPreviewCharacters,
      terminalProjectionCharacters: this.terminalProjectionCharacters,
      terminalPreviewCharacters: this.terminalPreviewCharacters,
    });
    return {
      schema: "agentloop.promptProjectionPolicy/v1",
      policyId: this.id,
      mode: input.stepEvidenceState === undefined ? "default" : "action_aware",
      adaptive: true,
      instruction: input.stepEvidenceState === undefined
        ? "Use the Runtime's default structured evidence and large-result projection rules."
        : `Project prior results toward nextAction=${input.currentDecisionView?.nextAction ?? input.stepEvidenceState.nextAction}; preserve canonical assessment gaps, receipts, diagnostics, artifact refs, caveats, and missing evidence before raw content.`,
      ...thresholds,
    };
  }
}

export class FullCatalogToolExposurePolicy implements ToolExposurePolicy {
  readonly id = "agentloop.fullCatalogToolExposurePolicy/v1";

  selectTools(input: StepExecutionInput): ToolCatalogDecision {
    const availableToolNames = input.availableTools.map((tool) => tool.name);
    return fullToolCatalog(this.id, availableToolNames);
  }
}

export function createStepExecutionStrategyProfile(
  profile: "action-aware" | "full-catalog",
  options: {
    readonly diagnosticProjectionCharacters?: number;
    readonly diagnosticPreviewCharacters?: number;
    readonly terminalProjectionCharacters?: number;
    readonly terminalPreviewCharacters?: number;
  } = {},
): StepExecutionStrategy {
  const promptProjectionPolicy = new DefaultPromptProjectionPolicy(options);
  if (profile === "full-catalog") {
    return new DefaultStepExecutionStrategy({
      id: "agentloop.fullCatalogStepExecutionStrategy/v1",
      toolExposurePolicy: new FullCatalogToolExposurePolicy(),
      promptProjectionPolicy,
    });
  }
  return new DefaultStepExecutionStrategy({
    id: "agentloop.actionAwareStepExecutionStrategy/v1",
    toolExposurePolicy: new DefaultToolExposurePolicy(),
    promptProjectionPolicy,
  });
}

function fullToolCatalog(policyId: string, availableToolNames: readonly string[]): ToolCatalogDecision {
  return {
    schema: "agentloop.toolCatalogDecision/v2",
    policyId,
    mode: availableToolNames.length === 0 ? "none" : "full",
    availableToolNames,
    preferredToolNames: availableToolNames,
    deprioritizedToolGroups: [],
  };
}

function activeToolNamesForEvidenceState(
  state: RuntimeStepEvidenceState,
  availableToolNames: readonly string[],
  priorToolEvidence: readonly AgentLoopToolEvidence[],
): readonly string[] | undefined {
  const setupToolNames = availableToolNames.filter((name) => SETUP_TOOL_NAMES.has(name));
  switch (state.nextAction) {
    case "acquire_source_evidence":
      return uniqueStrings([...setupToolNames, ...state.exploratoryToolNames]);
    case "materialize_runtime_result_evidence":
      return uniqueStrings([...setupToolNames, ...state.evidenceProducingToolNames]);
    case "produce_artifact":
      return state.recentPatchPreconditionFailure
        ? uniqueStrings([...setupToolNames, ...state.exploratoryToolNames, ...state.evidenceProducingToolNames])
        : uniqueStrings([...setupToolNames, ...state.evidenceProducingToolNames]);
    case "repair_command_contract":
    case "repair_artifact_source":
      return state.recentPatchPreconditionFailure
        ? uniqueStrings([...setupToolNames, ...state.exploratoryToolNames, ...state.evidenceProducingToolNames])
        : uniqueStrings([...setupToolNames, ...state.evidenceProducingToolNames]);
    case "repair_computation_binding":
    case "execute_repaired_computation":
      // The progress policy has already narrowed this state to the exact
      // command rerun needed to rebind declared computation inputs. Keep that
      // command preferred without inventing a second, looser recovery path.
      return uniqueStrings([...setupToolNames, ...state.evidenceProducingToolNames]);
    case "verify_existing_artifact":
    case "produce_required_evidence":
      return uniqueStrings([...setupToolNames, ...state.evidenceProducingToolNames]);
    case "submit_completion_candidate":
      // Completion is an outlet of the same model turn. Setup is available
      // for real capability changes, but must not be preferred as its carrier.
      return [];
  }
}

function deprioritizedToolGroups(input: {
  readonly deprioritizedToolNames: readonly string[];
  readonly state?: RuntimeStepEvidenceState;
  readonly reason: string;
  readonly preferWhen: string;
}): readonly DeprioritizedToolGroup[] {
  if (input.deprioritizedToolNames.length === 0) return [];
  const groups = [
    toolGroup("setup", input.deprioritizedToolNames.filter((name) => SETUP_TOOL_NAMES.has(name))),
    toolGroup("read_only_exploration", input.deprioritizedToolNames.filter((name) => isExploratoryTool(name, input.state))),
    toolGroup("evidence_production", input.deprioritizedToolNames.filter((name) => isEvidenceProducingTool(name, input.state))),
    toolGroup("other_authorized_tools", input.deprioritizedToolNames.filter((name) =>
      !SETUP_TOOL_NAMES.has(name)
      && !isExploratoryTool(name, input.state)
      && !isEvidenceProducingTool(name, input.state)
    )),
  ];
  return groups
    .filter((group): group is { readonly group: string; readonly toolNames: readonly string[] } => group !== undefined)
    .map((group) => ({
      group: group.group,
      toolNames: group.toolNames,
      reason: input.reason,
      preferWhen: input.preferWhen,
    }));
}

function toolGroup(group: string, toolNames: readonly string[]): { readonly group: string; readonly toolNames: readonly string[] } | undefined {
  return toolNames.length === 0 ? undefined : { group, toolNames };
}

function isExploratoryTool(name: string, state: RuntimeStepEvidenceState | undefined): boolean {
  return state?.exploratoryToolNames.includes(name) === true || EXPLORATORY_TOOL_NAMES.has(name);
}

function isEvidenceProducingTool(name: string, state: RuntimeStepEvidenceState | undefined): boolean {
  return state?.evidenceProducingToolNames.includes(name) === true || EVIDENCE_PRODUCING_TOOL_NAMES.has(name);
}

function hasSuccessfulNonSetupEvidence(evidence: readonly AgentLoopToolEvidence[]): boolean {
  return evidence.some((item) => !item.isError && !SETUP_TOOL_NAMES.has(item.toolName));
}

function unlockWhenForEvidenceState(state: RuntimeStepEvidenceState): string {
  switch (state.nextAction) {
    case "acquire_source_evidence":
      return "source evidence is acquired or the evidence state changes to artifact production, repair, verification, or completion";
    case "materialize_runtime_result_evidence":
      return "the authorized Runtime Result set is materialized and Assessment can verify its provenance, or the evidence state names a different next action";
    case "produce_artifact":
      return "a deliverable artifact exists, an actionable diagnostic requires repair, or source acquisition becomes the next action";
    case "repair_command_contract":
    case "repair_artifact_source":
      return "the artifact source has been repaired, rerun, or the evidence state names a different next action";
    case "repair_computation_binding":
      return "the command is rerun with declared computationInputs bound to its exact inputRefs, or the evidence state names a different next action";
    case "execute_repaired_computation":
      return "the committed computation is executed and its result is verified, or a new execution diagnostic requires repair";
    case "verify_existing_artifact":
      return "artifact acceptance is recorded or verification produces a diagnostic requiring repair";
    case "submit_completion_candidate":
      return "Assessment rejects the completion candidate or new evidence is required";
    case "produce_required_evidence":
      return "the missing required evidence changes to a more specific acquisition, artifact, verification, or completion action";
  }
}

function projectionThresholds(
  state: RuntimeStepEvidenceState | undefined,
  options: {
    readonly diagnosticProjectionCharacters: number;
    readonly diagnosticPreviewCharacters: number;
    readonly terminalProjectionCharacters: number;
    readonly terminalPreviewCharacters: number;
  },
): Pick<
  PromptProjectionDecision,
  "largeToolResultProjectionCharacters" | "largeToolResultPreviewCharacters"
> {
  if (state === undefined) return {};
  if (
    state.recentActionableDiagnostic
    || state.nextAction === "repair_artifact_source"
    || (state.nextAction === "produce_artifact" && state.workProduct.status === "process_artifact_available")
  ) {
    return {
      largeToolResultProjectionCharacters: options.diagnosticProjectionCharacters,
      largeToolResultPreviewCharacters: options.diagnosticPreviewCharacters,
    };
  }
  if (state.nextAction === "verify_existing_artifact" || state.nextAction === "submit_completion_candidate") {
    return {
      largeToolResultProjectionCharacters: options.terminalProjectionCharacters,
      largeToolResultPreviewCharacters: options.terminalPreviewCharacters,
    };
  }
  return {};
}

function validateProjectionThresholds(projection: number, preview: number, label: string): void {
  if (!Number.isInteger(projection) || projection < 1) {
    throw new TypeError(`${label} projection characters must be a positive integer`);
  }
  if (!Number.isInteger(preview) || preview < 1) {
    throw new TypeError(`${label} preview characters must be a positive integer`);
  }
  if (preview > projection) {
    throw new TypeError(`${label} preview characters must not exceed projection characters`);
  }
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

const SETUP_TOOL_NAMES = new Set(["load_skill"]);
const EXPLORATORY_TOOL_NAMES = new Set([
  "computer_find_files",
  "computer_list_directory",
  "computer_read_file",
  "computer_read_files",
  "computer_read_json",
  "computer_inspect_table",
  "computer_search_text",
  "extract_source_tables",
  "read_source",
  "visible_find_files",
  "visible_read_file",
  "visible_read_files",
  "visible_extract_tables",
  "visible_list_directory",
  "webfetch",
  "websearch",
]);
const EVIDENCE_PRODUCING_TOOL_NAMES = new Set([
  "computer_patch_file",
  "computer_write_file",
  "computer_run_command",
  "convert_artifact",
  "extract_source_tables",
  "visible_extract_tables",
  "verify_artifact_acceptance",
]);

function compactLoopEvidenceState(state: RuntimeStepEvidenceState): CompactLoopEvidenceState {
  return {
    ...(state.evidenceDecision === undefined ? {} : { evidenceDecision: projectEvidenceDecisionForPrompt(state.evidenceDecision) }),
    nextAction: state.nextAction,
    ...(state.pendingComputation === undefined ? {} : { pendingComputation: state.pendingComputation }),
    ...(state.requiredWorkflowAction === undefined ? {} : { requiredWorkflowAction: state.requiredWorkflowAction }),
    missingRequiredEvidenceKinds: state.missingRequiredEvidenceKinds,
    pendingCandidateEvidenceKinds: state.pendingCandidateEvidenceKinds,
    missingToolEvidenceKinds: state.missingToolEvidenceKinds,
    workProduct: {
      status: state.workProduct.status,
      ...(state.workProduct.expectedArtifactKind === undefined
        ? {}
        : { expectedArtifactKind: state.workProduct.expectedArtifactKind }),
      deliverableArtifactPaths: state.workProduct.deliverableArtifacts.map((artifact) => artifact.path),
      processArtifactPaths: state.workProduct.processArtifacts.map((artifact) => artifact.path),
      deliverableArtifacts: state.workProduct.deliverableArtifacts.map(compactLoopArtifactRef),
      processArtifacts: state.workProduct.processArtifacts.map(compactLoopArtifactRef),
    },
    recentActionableDiagnostic: state.recentActionableDiagnostic,
    recentPatchPreconditionFailure: state.recentPatchPreconditionFailure,
    evidenceProducingToolNames: state.evidenceProducingToolNames,
    exploratoryToolNames: state.exploratoryToolNames,
  };
}

function compactLoopArtifactRef(artifact: RuntimeStepArtifactRef): CompactLoopArtifactRef {
  return {
    path: artifact.path,
    sourceTool: artifact.sourceTool,
    toolCallId: artifact.toolCallId,
    ...(artifact.bytes === undefined ? {} : { bytes: artifact.bytes }),
    ...(artifact.sha256 === undefined ? {} : { sha256: artifact.sha256 }),
    ...(artifact.artifactKind === undefined ? {} : { artifactKind: artifact.artifactKind }),
    ...(artifact.acceptanceProfile === undefined ? {} : { acceptanceProfile: artifact.acceptanceProfile }),
  };
}

function loopCurrentStageObjective(mode: "current_to_next" | "terminal_candidate", priorToolEvidenceCount: number): string {
  if (mode === "terminal_candidate") {
    return "Produce one non-empty completion candidate using only evidence already present in this Plan step.";
  }
  if (priorToolEvidenceCount === 0) {
    return "Plan and execute the first bounded evidence/tool batch for this Plan step.";
  }
  return "Advance from existing tool evidence toward completion without reacquiring already satisfied facts.";
}
