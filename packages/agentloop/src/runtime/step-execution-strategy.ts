import { projectEvidenceDecisionForPrompt } from "./evidence-decision-projection.ts";
import type { AgentLoopToolEvidence, ModelToolDefinition } from "./contracts.ts";
import type { CurrentDecisionViewProjection } from "./current-decision-view.ts";
import type { StepSemanticFrame } from "./step-semantic-frame.ts";
import { requiresArtifactCheck, type RuntimeStepArtifactRef, type RuntimeStepEvidenceState } from "./tool-progress-policy.ts";

export const KEEP_REVIEWED_CANDIDATE: ModelToolDefinition = {
  name: "keep_reviewed_candidate",
  description: "Finalize the unchanged reviewed answer and selections after checking the advice. Use alone.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

// Only the Runtime's own review control changes the decision boundary.
// A registered operation with the same name cannot force structured output.
export function executionToolChoice(tools: readonly ModelToolDefinition[]) {
  return tools.includes(KEEP_REVIEWED_CANDIDATE) ? "required" : "auto";
}

export interface StepExecutionInput {
  readonly modelStep: number;
  readonly maxSteps: number;
  readonly hardLimit: number;
  /** Prefer a completion candidate; availableTools already reflects the current decision boundary. */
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
  readonly handoffContract?: {
    readonly reusableOutputPolicy: string;
    readonly forbiddenMoves: readonly string[];
  };
  readonly toolCatalog?: LoopStepToolCatalogFrame;
  readonly projectionIntent?: PromptProjectionDecision;
}

const FILE_SUBMISSION_INSTRUCTIONS = {
  text: "Name these registered files in the answer. Their registration is complete; do not register unchanged files again to submit the result.",
  control: "Name these registered files in output. Their registration is complete; do not register unchanged files again to submit the result.",
  deliveries: "Runtime carries these registered versions into the candidate. Keep the existing bindings and omit their targets from deliveries.",
} as const;

const RESULT_SUBMISSION_INSTRUCTIONS = {
  text: "When ready, return the current Step's result as assistant text without tool calls. This submits a candidate for Assessment; Runtime publishes the Result and advances the Plan. Do not repeat a domain tool call to record progress or hand off an already obtained result. If a concrete requirement still needs new evidence or an effect, use the authorized tool for that gap.",
  control: "When ready, submit the current Step's result with submit_step_candidate alone. Runtime assesses and publishes it; do not repeat a domain tool call to record progress or hand off an already obtained result. Use an execution tool only for a concrete remaining gap.",
} as const;

/** Model-only view; the strategy decision retains its full public shape. */
export function projectLoopStepFrameForPrompt(decision: StepExecutionDecision, submission?: keyof typeof FILE_SUBMISSION_INSTRUCTIONS) {
  const { projectionIntent, currentStage, ...frame } = decision.loopStepFrame;
  const { toolUsePolicy, ...stage } = currentStage;
  const view = frame.currentDecisionView;
  const targets = view?.workProducts?.deliveryTargets ?? [];
  const registered = submission && view?.candidateReadiness.readyForAssessment
    && targets.length > 0 && targets.every(target => target.registeredArtifactRef && target.bytes > 0);
  const ready = submission && view?.candidateReadiness.readyForAssessment;
  const projectedStage = view !== undefined && toolUsePolicy === view.instruction ? stage : currentStage;
  return {
    currentStage: {
      ...(ready ? {
        submission: RESULT_SUBMISSION_INSTRUCTIONS[submission === "text" ? "text" : "control"]
          + (registered ? ` ${FILE_SUBMISSION_INSTRUCTIONS[submission]}` : ""),
        ...(registered ? { registeredFiles: targets.map(target => ({ targetId: target.targetId, path: target.path, artifactRef: target.registeredArtifactRef })) } : {}),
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
        recentToolNames: [...new Set(input.priorToolEvidence.slice(-6).map((item) => item.invokedToolName ?? item.toolName))],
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
        phase: "execution",
        objective: "Address the current work using the available evidence and methods.",
        toolUsePolicy: input.convergenceOnly && input.toolCatalog.mode !== "none"
          ? "Prefer a completion candidate from existing evidence. Use available tools only for missing evidence and consume their results before completing."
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
    return fullToolCatalog(this.id, availableToolNames);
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
        : "Preserve exact current observations, limitations, failures and unmet criteria.",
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
  if (state.recentActionableDiagnostic) {
    return {
      largeToolResultProjectionCharacters: options.diagnosticProjectionCharacters,
      largeToolResultPreviewCharacters: options.diagnosticPreviewCharacters,
    };
  }
  if (requiresArtifactCheck(state)) {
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

function compactLoopEvidenceState(state: RuntimeStepEvidenceState): CompactLoopEvidenceState {
  return {
    ...(state.evidenceDecision === undefined ? {} : { evidenceDecision: projectEvidenceDecisionForPrompt(state.evidenceDecision) }),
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
