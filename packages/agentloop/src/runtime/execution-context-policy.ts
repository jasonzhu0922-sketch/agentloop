import { projectExecutionContractBinding } from "./execution-contract-projection.ts";
import { encodeSelectedContext } from "./selected-context-encoding.ts";
import { assembleStageContext, bindStageContextSection } from "./stage-context-assembly.ts";
import { USER_AUTHORITY_COPIES } from "./stage-context-sharing.ts";
import { renderPromptBlocks } from "./prompt-sections.ts";
import { contextValueSource } from "./context-presentation.ts";
import { projectUserAuthorityForPrompt } from "./user-authority.ts";
import type { ConversationWorkingSet, ExecutionPlan, EvidenceKind, StepEvidence } from "../planning/contracts.ts";
import { stepHasSourceKind, stepResolvedToolNames, stepUsesTool } from "../planning/step-execution-binding.ts";
import { formatAvailableSkills } from "../skills/skill-context.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";
import { skillExecutionRootEnvName } from "../tools/skill-loader.ts";
import type { DynamicPromptProfile, TaskProfile } from "./dynamic-prompt.ts";
import { formatDynamicPromptContext, projectTaskProfileForPrompt } from "./dynamic-prompt.ts";
import { deriveStepSemanticFrame } from "./step-semantic-frame.ts";
import { runtimeStepToolProgressPolicy, type RuntimeToolProgressPolicy, type RuntimeWorkflowEvidenceAction } from "./tool-progress-policy.ts";
import type {
  RuntimeContextSnapshot,
  SkillExecutionRootGrant,
  UploadedSourceSummary,
  VisibleDirectoryGrant,
} from "./contracts.ts";
import type { RuntimeDecisionCommit } from "./decision-ledger.ts";
import type { ResolvedOperationBinding } from "./decision-binding.ts";
import { runtimeResultBindingsForStep, type RuntimeResultBinding } from "./runtime-result.ts";
import type { RuntimeUserAuthorityContext } from "./user-authority.ts";

// These instructions describe invariant execution rules. Current grants, accepted
// choices, Result scopes and work boundaries remain in the dynamic projection.
const EXECUTION_GUIDANCE = [
  "Choose actions with material expected benefit for unmet requirements. Submit a candidate when supported, preserving limitations.",
  "Before writing a script or custom code to create, convert, inspect, or verify an artifact, check whether an exposed purpose-built Tool or loaded Skill workflow already handles that operation.",
  "Reuse existing satisfied receipts and prepared inputs. Read only readableResultIds. Historical summaries do not establish coverage. Prefer scope-matched current-stage evidence for this stage and retain conflicting provenance.",
  "Source observations must match the required source identity, current version and observed coverage. A kernel upload read can contribute those neutral observations across a changed execution method. Explicit Skill/workflow obligations still require their admitted producer; a similar evidence-kind label cannot replace that action.",
  "Every exact/required decisionLedger entry is a Runtime-authoritative user choice. Preserve its selected option IDs and identity references in downstream work. A changed choice requires a new Human-in-the-Loop request; do not substitute a related entity, option, or interpretation.",
  "If an exposed Tool declares identity or option binding fields, the Runtime rejects contradictory values before its effect and returns repair feedback. An explicit contradiction that survives in external evidence is retained as a delivery caveat, not treated as a missing HIL response.",
].join("\n");

export function buildStepRuntimeContextSnapshot(input: {
  readonly step: ExecutionPlan["steps"][number];
  readonly plan: ExecutionPlan;
  readonly skills: readonly PrivateSkill[];
  readonly workspaceRoot: string;
  readonly visibleDirectories?: readonly VisibleDirectoryGrant[];
  readonly sources?: readonly UploadedSourceSummary[];
  readonly skillExecutionRoots?: readonly SkillExecutionRootGrant[];
  readonly taskProfile: TaskProfile;
  readonly operationProfile: DynamicPromptProfile;
  readonly requiresFileOutput: boolean;
  readonly readableResultIds?: ReadonlySet<string>;
  readonly conversationWorkingSet?: ConversationWorkingSet;
  readonly priorArtifactInput?: import("../planning/contracts.ts").StepAssessmentInput["priorArtifactInput"];
  readonly decisionLedger?: readonly RuntimeDecisionCommit[];
  readonly userAuthority?: RuntimeUserAuthorityContext;
  readonly providedAuthorityInstruction?: string;
  /** Only paired hosts may omit the operating principle already supplied in System. */
  readonly systemProfileGuidanceProvided?: boolean;
  readonly contractEncoding?: "inline" | "references";
  readonly resolvedOperationBindings?: readonly ResolvedOperationBinding[];
}): Omit<RuntimeContextSnapshot, "id" | "supersedesId"> {
  const visibleDirectories = input.visibleDirectories ?? [];
  const sources = input.sources ?? [];
  const skillExecutionRoots = input.skillExecutionRoots ?? [];
  const usesWebTools = stepHasSourceKind(input.step, "web");
  const usesVisibleDirectoryTools = stepHasSourceKind(input.step, "visible_directory");
  const usesSourceTools = stepHasSourceKind(input.step, "uploaded_source");
  const stepSemanticFrame = deriveStepSemanticFrame({
    step: input.step,
    plan: input.plan,
    skills: input.skills,
    visibleDirectories,
    sources,
    taskProfile: input.taskProfile,
    operationProfileId: input.operationProfile.id,
    requiresFileOutput: input.requiresFileOutput,
    conversationWorkingSet: input.conversationWorkingSet,
  });
  const stepDependencyContexts = buildStepDependencyContexts(input.step, input.plan, stepSemanticFrame);
  const resultBindings = runtimeResultBindingsForStep(input.plan, input.step);
  const hasStructuredJsonArtifactDependencies = hasStructuredJsonArtifacts(stepDependencyContexts);
  const conversationReuseContext = buildConversationReuseContext(input.conversationWorkingSet, resultBindings,
    input.readableResultIds);
  const boundOutcomeConversion = boundOutcomeConversionDirective(input);
  const planStepHandoffFrame = buildPlanStepHandoffFrame(input.step, input.plan, stepSemanticFrame);
  const evidenceAcquisitionDiscipline = buildEvidenceAcquisitionDiscipline({
    stepSemanticFrame,
    usesWebTools,
    usesVisibleDirectoryTools,
    usesSourceTools,
  });
  const userAuthority = input.userAuthority === undefined ? undefined : projectUserAuthorityForPrompt(input.userAuthority, input.providedAuthorityInstruction);
  const stageInput = { scope: { runId: input.plan.runId, planId: input.plan.id,
    planVersion: input.plan.version, stepId: input.step.id, phase: "execution" }, required: [
    { key: "priorArtifactInput", sourceId: "execution:prior-artifact", role: "input", value: input.priorArtifactInput, optional: true },
    { key: "userAuthority", sourceId: "execution:user-authority", role: "goal", value: userAuthority, optional: true },
    { key: "currentPlanStep", sourceId: "execution:local-contract", role: "local_contract", value: {
          id: input.step.id,
          objective: input.step.objective,
          role: input.step.role,
          executionBinding: projectExecutionContractBinding(input.step.executionBinding, input.step.successCriteria, input.contractEncoding),
          ...(input.step.evidenceContract === undefined ? {} : { evidenceContract: input.step.evidenceContract }),
          successCriteria: input.step.successCriteria,
        } },
    { key: "resultBindings", sourceId: "execution:formal-result-bindings", role: "input", value: resultBindings },
    { key: "decisionLedger", sourceId: "execution:accepted-decisions", role: "constraints", value: input.decisionLedger ?? [] },
    { key: "resolvedOperationBindings", sourceId: "execution:operation-bindings", role: "constraints", value: input.resolvedOperationBindings ?? [] },
  ], supporting: {
        ...(input.requiresFileOutput ? { artifactProductionGuidance: "Use the loaded Skill's supported production path. Prove a small representative artifact through its build/check path before expanding large content; then validate meaningful batches against their current source versions. Keep verified material and repair the named issue locally. Prefer a check that resolves the present uncertainty over more unchecked authoring or rewriting a generator. Intermediate checks prove their own scope, not final usability or completion." } : {}),
        ...(input.plan.admission === undefined ? {} : { planAdmission: input.plan.admission, roundScope: input.plan.roundScope,
          ...(input.plan.admission.mode === "provisional" ? { admissionBoundary: "Complete only the admitted local work and publish it for assessment. This Plan supports final targets without owning them. Its Result is intermediate evidence; final delivery requires a new admitted Plan. Existing grants and effect controls remain authoritative." } : {}) }),
        ...(boundOutcomeConversion === undefined ? {} : { boundOutcomeConversion }),
        stepSemanticFrame,
        planStepHandoffFrame,
        ...(stepDependencyContexts === undefined ? {} : { stepDependencyContexts }),
        ...(input.operationProfile.id === "data_analysis" && stepDependencyContexts !== undefined
          ? {
            stageEvidencePrecedence:
              "For multi-stage data analysis, dependency evidence is input, not a veto over this stage. If this stage obtains successful evidence with a comparable scope that conflicts with a prior-stage result, use this stage's evidence as authoritative for the current conclusion. Preserve the prior result as provenance and disclose a material conflict, but do not re-fetch or revalidate solely to reconcile the two. Escalate only for an explicit user verification request, an evidence gap, failed/incomplete current evidence, or a Runtime high-risk gate.",
          }
          : {}),
        ...(hasStructuredJsonArtifactDependencies
          ? {
            structuredArtifactConsumptionDiscipline:
              "Use Runtime-prepared bound evidence first and read_result for missing windows. For workspace JSON use computer_read_file select.kind=json and nextRead for paging.",
          }
          : {}),
        ...(evidenceAcquisitionDiscipline === undefined ? {} : { evidenceAcquisitionDiscipline }),
        workspace: { root: input.workspaceRoot, filePolicy: "workspace-write" },
        visibleDirectories,
        visibleCommandRoots: visibleDirectories.map((root) => ({
          rootId: root.id,
          name: root.name,
          cwd: `@visible/${root.id}`,
          readOnly: true,
        })),
        sources,
        skillExecutionRoots: skillExecutionRoots.map((root) => ({
          id: root.id,
          skillId: root.skillId,
          name: root.name,
          cwd: root.cwd,
          ...(root.invocationMode === undefined ? {} : { invocationMode: root.invocationMode }),
          ...(root.invocationMode === "named-actions" ? {} : { env: skillExecutionRootEnvName(root) }),
          readOnly: true,
        })),
        ...(input.conversationWorkingSet?.evidenceLedger === undefined
          ? {}
          : { conversationEvidenceLedger: input.conversationWorkingSet.evidenceLedger }),
        ...(conversationReuseContext === undefined ? {} : { conversationReuseContext }),
        // The paired profile below owns guidance; this view retains its identity.
        operationProfile: input.systemProfileGuidanceProvided
          ? { id: input.operationProfile.id, name: input.operationProfile.name, description: input.operationProfile.description }
          : input.operationProfile,
        ...(skillExecutionRoots.length > 0 && input.requiresFileOutput
          ? { skillArtifactWorkflowDiscipline: skillArtifactWorkflowDiscipline(input.workspaceRoot, skillExecutionRoots) }
          : {}),
        ...(usesWebTools && input.taskProfile.researchPolicy !== undefined
          ? {
            researchPolicy: input.taskProfile.researchPolicy,
            researchDiscipline:
              "Apply researchPolicy only to the current Plan step. First decompose the user request into explicit claim units (for example identity, relationship, date/status, and disputed-claim correction) and keep a coverage ledger for each claim. Generate one complete query per uncovered claim using exact entities, aliases, relationship terms, dates, and source roles; for relationship claims include the relationship vocabulary and a provenance cue such as interview, autobiography, profile, or independent report instead of a vague 'relationship keywords' query. Never emit a placeholder such as 'keywords', a single character, or a token split from a result title. Treat Q&A, copied aggregators, dictionaries, and encyclopedia hits as discovery leads unless a readable source explicitly supports the claim. Rank a possible next retrieval only by its expected marginal gain in claim coverage, independent corroboration, freshness, or citation traceability; if it has no material gain, summarize instead. Search results establish discovery references, not source-content evidence: when the current evidence contract requires source_summary, read the strongest relevant accessible source with an exposed source-content Tool before proposing completion. Official or first-party sources are preferred when useful and accessible, but are a completion gate only when researchPolicy.authorityNeed is official_required. Never exceed three web searches for a current Plan step, even when the policy budget is larger; after that boundary, summarize canonical evidence and explicitly caveat unresolved claims.",
          }
          : {}),
        ...(usesVisibleDirectoryTools
          ? {
            visibleSourceDiscipline:
              "Use visible_* tools for user-authorized visibleDirectories. Treat visible_read_file and visible_read_files "
              + "and visible_extract_tables results as successful source reads even when later context shows only structured evidence projections; "
              + "the full canonical tool evidence remains persisted for assessment. Prefer visible_read_files batches for "
              + "multiple text sourceRefs, and visible_extract_tables for spreadsheet sourceRefs when table rows are needed. Do not switch to computer_read_file for visible directory sources; computer_read_file "
              + "reads the workspace root, not the visible directory grant. If computer_run_command is needed to process "
              + "visible source files with a local parser, set cwd to the matching read-only @visible/<rootId> command root "
              + "from visibleCommandRoots and pass the relative paths/sourceRefs returned by visible_* tools. Do not reconstruct "
              + "absolute visible-directory paths, and do not use ls/find for visible source discovery.",
          }
          : {}),
        ...(usesSourceTools
          ? {
            uploadedSourceDiscipline:
              "Use extract_source_tables for authorized uploaded CSV, XLSX, or XLSM sources when structured fields, rows, or counts are needed; it returns coordinate-preserving evidence and a durable artifact. Use read_source for text/chunk inspection. Treat both results as canonical "
              + "source evidence. When reading consecutive uploaded chunks, pass chunkIndex as the start and "
              + "maxChunks as the window size. "
              + "Do not use computer_read_file for uploaded sources; uploaded source storage "
              + "paths are not a workspace authorization surface. Do not claim complete file analysis beyond "
              + "the summary and chunks actually inspected.",
          }
          : {}),
  } } satisfies Parameters<typeof assembleStageContext>[0];
  const stageInputs = assembleStageContext(stageInput);
  const selected = stageInputs.view;
  const suffix = [formatDynamicPromptContext(input.taskProfile, input.systemProfileGuidanceProvided === true), formatAvailableSkills(input.skills)].filter(Boolean).join("\n");
  const renderExecutionContext = (view: Readonly<Record<string, unknown>>, primaryKeys: readonly string[],
    copies: readonly import("./stage-context-sharing.ts").StageContextCopy[], root = "execution_context") => {
    const encoded: Readonly<Record<string, unknown>> = encodeSelectedContext(view, primaryKeys, [...USER_AUTHORITY_COPIES,
      { primary: ["currentPlanStep", "evidenceContract"], duplicate: ["planStepHandoffFrame", "currentStep", "evidenceContract"] },
      { primary: ["stepSemanticFrame", "completionBoundary"], duplicate: ["planStepHandoffFrame", "currentStep", "evidenceContract", "requiredKinds"] },
      ...(input.step.executionBinding.evaluationContract?.requirements ?? []).flatMap((requirement, index) => {
        const criterion = input.step.successCriteria.findIndex(item => JSON.stringify(item) === JSON.stringify(requirement.criterion));
        return criterion < 0 ? [] : [{ primary: ["currentPlanStep", "successCriteria", String(criterion)],
          duplicate: ["currentPlanStep", "executionBinding", "evaluationContract", "requirements", String(index), "criterion"] }];
      }),
      ...copies]).view;
    // This phase owns the order of its already selected values. Protecting
    // exact reference anchors above must not put changing decision metadata
    // before the work contract. Reordering preserves every key and reference.
    const decisionKeys = ["runtimeResultContext", "decisionWorkingSet", "loopStepFrame", "contextOrganization",
      "userAuthority", "decisionLedger", "resolvedOperationBindings"];
    const decisionSet = new Set(decisionKeys);
    const ordered = Object.fromEntries([
      ...Object.entries(encoded).filter(([key]) => !decisionSet.has(key)),
      ...decisionKeys.filter(key => Object.hasOwn(encoded, key)).map(key => [key, encoded[key]]),
    ]);
    return [
      `<${root} source="server">`,
      JSON.stringify(ordered),
      `</${root}>`,
    ].join("\n");
  };
  const render: Parameters<typeof bindStageContextSection>[2] = renderExecutionContext;
  const renderWorkSplit: NonNullable<Parameters<typeof bindStageContextSection>[3]> = (view, primaryKeys, copies) => {
    const { currentPlanStep: _combined, ...current } = view;
    const { executionBinding, ...work } = view.currentPlanStep as {
      executionBinding: { evaluationContract?: unknown } & Readonly<Record<string, unknown>>;
    } & Readonly<Record<string, unknown>>;
    const { evaluationContract, ...currentExecutionBinding } = executionBinding;
    // Evaluation references and criteria stay in one encoding root. The live
    // operation/source binding remains with current permissions in the tail.
    const admitted = { currentPlanStep: { ...work,
      ...(evaluationContract === undefined ? {} : { executionBinding: { evaluationContract } }) } };
    return {
      stableContent: renderExecutionContext(admitted, ["currentPlanStep"], []),
      dynamicContent: renderExecutionContext({ currentExecutionBinding, ...current },
        primaryKeys.filter(key => key !== "currentPlanStep"),
        copies.filter(copy => copy.primary[0] !== "currentPlanStep" && copy.duplicate[0] !== "currentPlanStep"), "execution_state"),
    };
  };
  const blocks = renderPromptBlocks([{ key: "runtime.base", contextNeeds: stageInputs.needs,
    contextSources: stageInputs.sources, content: render(selected, stageInputs.primaryKeys, []),
    historyPrefixV2: renderWorkSplit(selected, stageInputs.primaryKeys, []) },
    { key: "runtime.execution-guidance", stability: "stable", content: EXECUTION_GUIDANCE },
    { key: "runtime.profile", content: suffix, contextSources: [contextValueSource(
      "execution:profile-guidance", projectTaskProfileForPrompt(input.taskProfile, input.systemProfileGuidanceProvided === true),
      { runId: input.plan.runId, planId: input.plan.id, stepId: input.step.id, phase: "execution" }),
    ] },
  ]);
  bindStageContextSection(blocks.promptSections.sections[0]!, stageInputs, render, renderWorkSplit);
  return {
    phase: "execution", resultBindings,
    ...(input.userAuthority === undefined ? {} : { userAuthority: input.userAuthority }),
    ...(input.decisionLedger === undefined || input.decisionLedger.length === 0 ? {} : { decisionLedger: input.decisionLedger }),
    ...(input.resolvedOperationBindings === undefined || input.resolvedOperationBindings.length === 0 ? {} : { resolvedOperationBindings: input.resolvedOperationBindings }),
    ...blocks,
  };
}

/**
 * A completed Runtime result is immutable textual input, not a native
 * document artifact.  When the admitted step has the generic write/convert/
 * accept capability set, preserve that distinction in the execution prompt:
 * materialize the text as Markdown first, then use the shared converter.
 *
 * This is deliberately derived from persisted Plan bindings and the admitted
 * Step binding, rather than a broad PDF/Skill heuristic.  It is absent for
 * ordinary artifact generation, native file transformations, and any step
 * that lacks the complete conversion/acceptance path.
 */
function boundOutcomeConversionDirective(input: {
  readonly step: ExecutionPlan["steps"][number];
  readonly plan: ExecutionPlan;
  readonly requiresFileOutput: boolean;
  readonly taskProfile: TaskProfile;
}): {
  readonly schema: "agentloop.boundOutcomeConversion/v1";
  readonly source: "runtime_result";
  readonly sourceMaterializationFormat: "markdown";
  readonly requiredWorkflow: readonly ["computer_write_file", "convert_artifact", "verify_artifact_acceptance"];
  readonly instruction: string;
} | undefined {
  const resolvedTools = new Set(stepResolvedToolNames(input.step));
  const needsArtifactAcceptance = input.step.evidenceContract?.requiredKinds.includes("artifact_acceptance") === true;
  if (
    (input.plan.resultBindings?.length ?? 0) === 0
    || !input.requiresFileOutput
    || input.taskProfile.deliverySurface !== "workspace_artifact"
    || !needsArtifactAcceptance
    || !resolvedTools.has("computer_write_file")
    || !resolvedTools.has("convert_artifact")
    || !resolvedTools.has("verify_artifact_acceptance")
  ) return undefined;
  return {
    schema: "agentloop.boundOutcomeConversion/v1",
    source: "runtime_result",
    sourceMaterializationFormat: "markdown",
    requiredWorkflow: ["computer_write_file", "convert_artifact", "verify_artifact_acceptance"],
    instruction: "This step transforms a bound prior Runtime result. Read the required result content, create one non-empty reusable .md workspace artifact with computer_write_file, convert that exact artifact with convert_artifact to the requested target format, then verify the converted output with verify_artifact_acceptance. Do not bypass this conversion boundary with a custom renderer or direct target-format generator.",
  };
}

function buildPlanStepHandoffFrame(
  step: ExecutionPlan["steps"][number],
  plan: ExecutionPlan,
  frame: Pick<ReturnType<typeof deriveStepSemanticFrame>, "completionBoundary" | "phaseRole" | "evidenceMode" | "firstAction" | "outcomePolicy">,
):
  | {
      readonly schema: "agentloop.stepHandoffFrame/v1";
      readonly mode: "current_to_next";
      readonly currentStepId: string;
      readonly instruction: string;
      readonly currentStep: Omit<StepHandoffStep, "objective">;
      readonly nextStage: {
        readonly kind: "direct_dependents" | "next_pending";
        readonly steps: readonly StepHandoffNextStep[];
      };
      readonly handoffContract: {
        readonly reusableEvidenceKinds: readonly EvidenceKind[];
        readonly resultPublicationPolicy: string;
        readonly currentStepBoundary: string;
        readonly nextStepBoundary: string;
        readonly earlyDownstreamArtifactPolicy: string;
        readonly forbiddenMoves: readonly string[];
      };
    }
  | {
      readonly schema: "agentloop.stepHandoffFrame/v1";
      readonly mode: "terminal_current_only";
      readonly currentStepId: string;
      readonly instruction: string;
      readonly currentStep: Omit<StepHandoffStep, "objective">;
      readonly handoffContract: {
        readonly reusableEvidenceKinds: readonly EvidenceKind[];
        readonly resultPublicationPolicy: string;
        readonly currentStepBoundary: string;
        readonly forbiddenMoves: readonly string[];
      };
    } {
  // The formal current objective is already directly visible in currentPlanStep.
  const { objective: _currentObjective, ...currentStep } = compactHandoffStep(step, frame.completionBoundary);
  const reusableEvidenceKinds = reusableEvidenceKindsForStep(step);
  const nextStage = findNextStage(step, plan);
  if (nextStage.steps.length === 0) {
    return {
      schema: "agentloop.stepHandoffFrame/v1",
      mode: "terminal_current_only",
      currentStepId: step.id,
      instruction:
        "This is the final active Plan step. Complete the current step's boundary directly; no next-step handoff is required.",
      currentStep,
      handoffContract: {
        reusableEvidenceKinds,
        resultPublicationPolicy:
          "Submit only the candidate and evidence needed for Assessment to publish the current Step Result; do not invent a downstream handoff.",
        currentStepBoundary: summarizeCurrentStepBoundary(frame),
        forbiddenMoves: [
          "do not invent a downstream step or handoff target when no next active Plan stage exists",
          ...handoffForbiddenMovesForFrame(frame),
        ],
      },
    };
  }
  return {
    schema: "agentloop.stepHandoffFrame/v1",
    mode: "current_to_next",
    currentStepId: step.id,
    instruction:
      "Complete the current step's primary result so Assessment can publish one formal Step Result for the next Plan stage. Preserve any early downstream-looking work product as a candidate rather than allowing it to replace the current result.",
    currentStep,
    nextStage,
    handoffContract: {
      reusableEvidenceKinds,
      resultPublicationPolicy:
        "The completion candidate should name reusable evidence, artifact paths, summaries, caveats, and missing facts so Assessment can publish one Step Result that the next stage consumes through ResultBinding.",
      currentStepBoundary: summarizeCurrentStepBoundary(frame),
      nextStepBoundary:
        "The next stage is context for semantic continuity only. Its final deliverable does not replace the current step's primary result; any earlier work product is preserved as a candidate for the next stage to evaluate.",
      earlyDownstreamArtifactPolicy: frame.outcomePolicy.earlyDownstreamArtifactInstruction,
      forbiddenMoves: [
        "do not let a downstream-looking work product replace the current step's primary result",
        "do not reacquire evidence already satisfied by the current step when handing off to the next step",
        ...handoffForbiddenMovesForFrame(frame),
      ],
    },
  };
}

interface StepHandoffStep {
  readonly id: string;
  readonly objective: string;
  readonly role?: ExecutionPlan["steps"][number]["role"];
  readonly status: ExecutionPlan["steps"][number]["status"];
  readonly evidenceContract?: ExecutionPlan["steps"][number]["evidenceContract"];
}

interface StepHandoffNextStep extends StepHandoffStep {
  readonly dependsOnCurrent: boolean;
  readonly requiredInputsFromCurrent: readonly string[];
}

function compactHandoffStep(
  step: ExecutionPlan["steps"][number],
  completionBoundary?: readonly EvidenceKind[],
): StepHandoffStep {
  return {
    id: step.id,
    objective: truncateContextText(step.objective, STEP_HANDOFF_OBJECTIVE_LIMIT),
    ...(step.role === undefined ? {} : { role: step.role }),
    status: step.status,
    ...(completionBoundary === undefined || completionBoundary.length === 0
      ? step.evidenceContract === undefined ? {} : { evidenceContract: step.evidenceContract }
      : {
        evidenceContract: {
          requiredKinds: completionBoundary,
          caveatPolicy: step.evidenceContract?.caveatPolicy ?? "none",
        },
      }),
  };
}

function findNextStage(
  step: ExecutionPlan["steps"][number],
  plan: ExecutionPlan,
): {
  readonly kind: "direct_dependents" | "next_pending";
  readonly steps: readonly StepHandoffNextStep[];
} {
  const activeSteps = plan.steps
    .filter((item) =>
      item.id !== step.id
      && item.retiredAt === undefined
      && item.status !== "completed"
    )
    .sort((left, right) => left.position - right.position);
  const directDependents = activeSteps.filter((item) => item.dependencies.includes(step.id));
  const selected = directDependents.length > 0 ? directDependents : activeSteps.filter((item) => item.position > step.position).slice(0, 1);
  return {
    kind: directDependents.length > 0 ? "direct_dependents" : "next_pending",
    steps: selected.slice(0, STEP_HANDOFF_NEXT_STEP_LIMIT).map((item) => ({
      ...compactHandoffStep(item),
      dependsOnCurrent: item.dependencies.includes(step.id),
      requiredInputsFromCurrent: requiredInputsFromCurrentStep(step, item),
    })),
  };
}

function reusableEvidenceKindsForStep(step: ExecutionPlan["steps"][number]): EvidenceKind[] {
  const kinds = step.evidenceContract?.requiredKinds ?? [];
  return kinds.filter(isReusableEvidenceKind);
}

function requiredInputsFromCurrentStep(
  current: ExecutionPlan["steps"][number],
  next: ExecutionPlan["steps"][number],
): string[] {
  const result = new Set<string>();
  if (next.dependencies.includes(current.id)) result.add("published Runtime Result");
  const currentKinds = new Set(current.evidenceContract?.requiredKinds ?? []);
  const nextKinds = new Set(next.evidenceContract?.requiredKinds ?? []);
  for (const kind of currentKinds) {
    if (nextKinds.has(kind) || isReusableEvidenceKind(kind)) result.add(kind);
  }
  if (stepUsesTool(next, (name) => /(?:write|create|export|verify|artifact)/iu.test(name))) {
    for (const kind of ["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request"] as const) {
      if (currentKinds.has(kind)) result.add(kind);
    }
  }
  if (stepUsesTool(next, (name) => /(?:read|source|visible|web|search|fetch)/iu.test(name))) {
    for (const kind of ["source_summary", "source_urls", "schema_summary", "record_counts", "structured_extraction_artifact", "explicit_caveats"] as const) {
      if (currentKinds.has(kind)) result.add(kind);
    }
  }
  return [...result].slice(0, STEP_HANDOFF_INPUT_LIMIT);
}

function isReusableEvidenceKind(kind: EvidenceKind): boolean {
  return kind === "source_summary"
    || kind === "source_urls"
    || kind === "schema_summary"
    || kind === "record_counts"
    || kind === "structured_extraction_artifact"
    || kind === "artifact_path"
    || kind === "artifact_non_empty"
    || kind === "artifact_acceptance"
    || kind === "artifact_openable"
    || kind === "format_matches_request"
    || kind === "explicit_caveats";
}

function summarizeCurrentStepBoundary(
  frame: Pick<ReturnType<typeof deriveStepSemanticFrame>, "completionBoundary" | "phaseRole" | "evidenceMode" | "firstAction" | "outcomePolicy">,
): string {
  return [
    `phaseRole=${frame.phaseRole}`,
    `evidenceMode=${frame.evidenceMode}`,
    `firstAction=${frame.firstAction}`,
    `primaryResult=${frame.outcomePolicy.primaryResult}`,
    `completionBoundary=${frame.completionBoundary.join(",") || "none"}`,
  ].join("; ");
}

function handoffForbiddenMovesForFrame(
  frame: Pick<ReturnType<typeof deriveStepSemanticFrame>, "phaseRole" | "evidenceMode">,
): string[] {
  const result: string[] = [];
  if (frame.phaseRole === "evidence_acquisition") {
    result.push("do not present a downstream-looking artifact as completion of the acquisition boundary");
  }
  if (frame.evidenceMode === "reuse_dependency_evidence") {
    result.push("do not redo dependency acquisition when the handoff evidence is already bound");
  }
  return result;
}

function buildEvidenceAcquisitionDiscipline(input: {
  readonly stepSemanticFrame: Pick<ReturnType<typeof deriveStepSemanticFrame>, "phaseRole" | "evidenceMode" | "firstAction">;
  readonly usesWebTools: boolean;
  readonly usesVisibleDirectoryTools: boolean;
  readonly usesSourceTools: boolean;
}): string | undefined {
  const shouldGuideAcquisition = input.stepSemanticFrame.phaseRole === "evidence_acquisition"
    || input.stepSemanticFrame.evidenceMode === "acquire_new_evidence"
    || input.stepSemanticFrame.firstAction === "inspect_available_sources"
    || input.usesWebTools
    || input.usesVisibleDirectoryTools
    || input.usesSourceTools;
  if (!shouldGuideAcquisition) return undefined;
  const lines = [
    "Treat the current step as one acquisition pass, not a fact-by-fact conversation.",
    "Before calling tools, identify the full set of independent facts needed to satisfy the current evidence contract.",
    "When several facts can be discovered from the same source family, fetch them in the same turn and prefer batch-capable or windowed reads over serial one-fact-at-a-time loops.",
    "Use visible_read_files batches for multiple visible file reads, read_source chunk windows for consecutive uploaded source chunks, and multiple web queries only when they are genuinely independent.",
    "Do not wait for Assessment to ask for the next obvious fact if the same source family can provide it now.",
    "Before stating an exact or current fact, identify the readable committed source text that supports it and check its date and scope. Search titles, snippets, URLs, successful-fetch receipts, and previous drafts are discovery or process evidence; they do not establish missing facts.",
    "If source text is absent, corrupted, truncated before the relevant passage, or contradictory, read the needed existing content window or obtain a readable source. Never fill missing names, dates, roles, or values from memory or an earlier rejected answer; report unresolved facts explicitly.",
  ];
  return lines.join(" ");
}

export function buildStepToolProgressPolicy(input: {
  readonly step: ExecutionPlan["steps"][number];
  readonly requiresFileOutput: boolean;
  readonly taskProfile?: TaskProfile;
  /** Exact format admitted for this artifact-producing Step. */
  readonly expectedArtifactFormat?: string;
  /** Structured targets owned or adopted by this Step. */
  readonly artifactTargets?: readonly import("../planning/contracts.ts").ArtifactTarget[];
  readonly workflowEvidenceActions?: readonly RuntimeWorkflowEvidenceAction[];
  readonly uploadedSources?: readonly UploadedSourceSummary[];
}): RuntimeToolProgressPolicy | undefined {
  const requiredKinds = input.step.evidenceContract?.requiredKinds ?? [];
  if (!input.requiresFileOutput && !stepRequiresRuntimeEvidenceProgress(requiredKinds) && input.step.executionBinding.targetIds.length === 0) return undefined;
  const ownsArtifactDelivery = input.requiresFileOutput || (input.artifactTargets?.length ?? 0) > 0;
  return runtimeStepToolProgressPolicy(requiredKinds, {
    targetIds: input.step.executionBinding.targetIds,
    expectedArtifactKind: !ownsArtifactDelivery || input.taskProfile?.artifactKind === "none" ? undefined : input.taskProfile?.artifactKind,
    ...(!ownsArtifactDelivery || input.expectedArtifactFormat === undefined ? {} : { expectedArtifactFormat: input.expectedArtifactFormat }),
    ...(input.artifactTargets === undefined || input.artifactTargets.length === 0 ? {} : { artifactTargets: input.artifactTargets }),
    artifactDeliveryRequired: input.requiresFileOutput,
    workflowEvidenceActions: input.workflowEvidenceActions,
    evidenceProducers: input.step.executionBinding.evidenceProducers,
    uploadedSources: input.uploadedSources,
    requiredUploadedSourceIds: input.step.executionBinding.requiredUploadedSourceIds,
    scope: stepRequiresArtifactEvidence(input.step)
      ? "artifact"
      : stepRequiresSourceEvidence(requiredKinds) ? "source" : "generic",
  });
}

function skillArtifactWorkflowDiscipline(
  workspaceRoot: string,
  skillExecutionRoots: readonly SkillExecutionRootGrant[],
): {
  readonly schema: "agentloop.skillArtifactWorkflowDiscipline/v1";
  readonly instruction: string;
  readonly commandRoots: readonly {
    readonly cwd: string;
    readonly name: string;
    readonly readOnly: true;
    readonly usage: string;
  }[];
  readonly writableWorkspaceRoot: string;
  readonly rules: readonly string[];
} {
  return {
    schema: "agentloop.skillArtifactWorkflowDiscipline/v1",
    instruction: "Apply only to the current Skill-bound file/artifact step.",
    commandRoots: skillExecutionRoots.map((root) => ({
      cwd: root.cwd,
      name: root.name,
      readOnly: true,
      usage: root.invocationMode === "named-actions"
        ? "Named-action-only: use current named tools with business inputs. This root is for read-only references, not direct command execution."
        : "Use this cwd for authorized auxiliary scripts and read-only assets; declared actions use named tools. Do not create outputs relative to this root.",
    })),
    writableWorkspaceRoot: workspaceRoot,
    rules: [
      "Named-action-only roots require their named tools; local_script is internal transport. A command admitted for a workspace, visible directory or auxiliary-script root does not authorize direct execution of another package's protected scripts.",
      "For a root admitting direct scripts, use its provided cwd and relative script path. Pass writable task paths as @workspace/<relative-path>; Runtime resolves this to the current workspace. Never create outputs relative to a read-only package root.",
      "After the required Skill entrypoint and generated brief/readiness file are read, move to authoring or building the artifact. Do not continue listing, searching, or reading Skill references unless a validator, build, render, or acceptance diagnostic identifies a concrete missing field or contract.",
      "Do not add optional strict QA or fail-on-warning command flags merely because a Skill supports them. Use strict QA gates only when the currentPlanStep evidenceContract, the user request, or a concrete Skill delivery rubric requires that QA evidence; otherwise surface warnings and complete only the declared evidenceContract. Runtime still records current-version file evidence; verifier availability must not add acceptance, openability, or format-check obligations.",
      "Completion still requires the currentPlanStep evidenceContract; Skill instructions, command success, and fileChanges are inputs to that evidence, not terminal completion by themselves.",
    ],
  };
}

function buildStepDependencyContexts(
  step: ExecutionPlan["steps"][number],
  plan: ExecutionPlan,
  currentStepSemanticFrame: Pick<ReturnType<typeof deriveStepSemanticFrame>, "phaseRole">,
):
  | {
      readonly schema: "agentloop.stepDependencyContexts/v1";
      readonly instruction: string;
      readonly currentStepId: string;
      readonly dependencies: readonly StepDependencyContext[];
    }
  | undefined {
  if (step.dependencies.length === 0) return undefined;
  const bindings = step.dependencies
    .map((dependencyId): StepDependencyContext | undefined => {
      const dependency = plan.steps.find((item) => item.id === dependencyId);
      if (dependency === undefined) return {
        stepId: dependencyId,
        status: "missing",
        satisfiedEvidenceKinds: [],
        caveatedEvidenceKinds: [],
        failedEvidenceKinds: [],
        missingRequiredEvidenceKinds: [],
        evidenceMetadata: [],
      };
      const summary = summarizeStepEvidence(dependency.evidence);
      const requiredKinds = dependency.evidenceContract?.requiredKinds ?? [];
      const satisfied = new Set(summary.satisfiedEvidenceKinds);
      const missingRequiredEvidenceKinds = requiredKinds.filter((kind) => !satisfied.has(kind));
      return {
        stepId: dependency.id,
        objective: dependency.objective,
        ...(dependency.role === undefined ? {} : { role: dependency.role }),
        status: dependency.status,
        ...(dependency.evidence?.publishedResult === undefined ? {} : {
          resultBinding: {
            schema: "agentloop.resultBinding/v1",
            result: dependency.evidence.publishedResult.ref,
            relation: "dependency",
          },
        }),
        ...(requiredKinds.length === 0 ? {} : { requiredEvidenceKinds: requiredKinds }),
        satisfiedEvidenceKinds: summary.satisfiedEvidenceKinds,
        caveatedEvidenceKinds: summary.caveatedEvidenceKinds,
        failedEvidenceKinds: summary.failedEvidenceKinds,
        missingRequiredEvidenceKinds,
        ...(dependency.evidence?.completionCaveat === undefined
          ? {}
          : { completionCaveat: dependency.evidence.completionCaveat }),
        ...(summary.sourceSummaryCandidate === undefined
          ? {}
          : { sourceSummaryCandidate: summary.sourceSummaryCandidate }),
        evidenceMetadata: summary.evidenceMetadata,
      };
    })
    .filter((binding): binding is StepDependencyContext => binding !== undefined);
  if (bindings.length === 0) return undefined;
  const earlyArtifactCandidates = candidateArtifactsFromDependencies(bindings, currentStepSemanticFrame);
  return {
    schema: "agentloop.stepDependencyContexts/v1",
    instruction:
      "Each completed dependency publishes a formal Runtime result and binds it with relation=dependency. Treat the binding's ResultRef as the only authoritative content identity for this step; step handoff carries metadata only and never re-projects tool content. Runtime prepares current authorized bound inputs before execution. Use the supplied content and coverage to ground this step; request missing windows only when needed. A pointer selects an already stored JSON subvalue; it never substitutes for unavailable source coverage. Preserve caveats and acquire only missing, stale, unresolved conflicts, or explicitly refreshed evidence. A successful scope-matched result obtained in the current step resolves a conflict for this step; retain the dependency as provenance instead of re-acquiring data solely to reconcile it.",
    currentStepId: step.id,
    dependencies: bindings,
    ...(earlyArtifactCandidates === undefined ? {} : { earlyArtifactCandidates }),
  };
}

interface StepDependencyContext {
  readonly stepId: string;
  readonly objective?: string;
  readonly role?: ExecutionPlan["steps"][number]["role"];
  readonly status: ExecutionPlan["steps"][number]["status"] | "missing";
  readonly resultBinding?: RuntimeResultBinding;
  readonly requiredEvidenceKinds?: readonly EvidenceKind[];
  readonly satisfiedEvidenceKinds: readonly string[];
  readonly caveatedEvidenceKinds: readonly string[];
  readonly failedEvidenceKinds: readonly string[];
  readonly missingRequiredEvidenceKinds: readonly EvidenceKind[];
  readonly completionCaveat?: StepEvidence["completionCaveat"];
  readonly sourceSummaryCandidate?: unknown;
  /** Step handoff carries metadata only; result content stays behind resultBinding. */
  readonly evidenceMetadata: readonly ProjectedEvidenceMetadata[];
}

interface EarlyArtifactCandidate {
  readonly sourceStepId: string;
  readonly resultBinding?: RuntimeResultBinding;
  readonly artifact: ProjectedArtifactRef;
}

function candidateArtifactsFromDependencies(
  dependencies: readonly StepDependencyContext[],
  current: Pick<ReturnType<typeof deriveStepSemanticFrame>, "phaseRole">,
): {
  readonly instruction: string;
  readonly artifacts: readonly EarlyArtifactCandidate[];
} | undefined {
  if (current.phaseRole !== "artifact_production" && current.phaseRole !== "delivery") return undefined;
  const artifacts = dependencies.flatMap((dependency) => {
    if (dependency.role !== "fact_acquisition") return [];
    return dependency.evidenceMetadata.flatMap((metadata) =>
      (metadata.artifacts ?? []).map((artifact) => ({
        sourceStepId: dependency.stepId,
        ...(dependency.resultBinding === undefined ? {} : { resultBinding: dependency.resultBinding }),
        artifact,
      }))
    );
  });
  if (artifacts.length === 0) return undefined;
  return {
    instruction:
      "These artifacts were materialized while an upstream fact-acquisition step was completing its primary evidence boundary. They are candidate work products, not already accepted final delivery. Before recreating or overwriting an equivalent artifact, inspect the dependency ResultRef and candidate receipt, then reuse, refine, or replace it only when the current step's requirements or acceptance evidence justify that choice.",
    artifacts,
  };
}

interface ProjectedEvidenceMetadata {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly isError: boolean;
  readonly resultSchemas: readonly string[];
  readonly evidenceKinds?: {
    readonly satisfied: readonly string[];
    readonly caveated: readonly string[];
    readonly failed: readonly string[];
  };
  readonly artifacts?: readonly ProjectedArtifactRef[];
}

interface ProjectedArtifactRef {
  readonly path: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly schema?: string;
  readonly kind?: string;
}

function summarizeStepEvidence(evidence: StepEvidence | undefined): {
  readonly satisfiedEvidenceKinds: readonly string[];
  readonly caveatedEvidenceKinds: readonly string[];
  readonly failedEvidenceKinds: readonly string[];
  readonly sourceSummaryCandidate?: unknown;
  readonly evidenceMetadata: readonly ProjectedEvidenceMetadata[];
} {
  const satisfied = new Set<string>();
  const caveated = new Set<string>();
  const failed = new Set<string>();
  const sourceSummaryCandidate = parseSourceSummaryCandidate(evidence?.candidateOutput);
  if (sourceSummaryCandidate !== undefined) satisfied.add("source_summary");
  const evidenceMetadata = (evidence?.toolCalls ?? [])
    .slice(-DEPENDENCY_TOOL_EVIDENCE_LIMIT)
    .map((toolCall) => {
      const parsed = parseJsonRecord(toolCall.result);
      const projection = projectToolResult(parsed);
      for (const kind of projection.evidenceKinds?.satisfied ?? []) satisfied.add(kind);
      for (const kind of projection.evidenceKinds?.caveated ?? []) caveated.add(kind);
      for (const kind of projection.evidenceKinds?.failed ?? []) failed.add(kind);
      return {
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        isError: toolCall.isError,
        resultSchemas: projection.resultSchemas,
        ...(projection.evidenceKinds === undefined ? {} : { evidenceKinds: projection.evidenceKinds }),
        ...(projection.artifacts.length === 0 ? {} : { artifacts: projection.artifacts }),
      };
    });
  return {
    satisfiedEvidenceKinds: [...satisfied].sort(),
    caveatedEvidenceKinds: [...caveated].sort(),
    failedEvidenceKinds: [...failed].sort(),
    ...(sourceSummaryCandidate === undefined ? {} : { sourceSummaryCandidate }),
    evidenceMetadata,
  };
}

function buildConversationReuseContext(
  workset: ConversationWorkingSet | undefined,
  resultBindings: readonly RuntimeResultBinding[],
  readable: ReadonlySet<string> | undefined,
):
  | {
      readonly schema: "agentloop.conversationReuseContext/v2";
      readonly instruction: string;
      readonly resultCards?: NonNullable<ConversationWorkingSet["resultCards"]>;
      readonly historicalResultCandidates?: readonly {
        readonly candidateId: string;
        readonly kind: NonNullable<ConversationWorkingSet["resultCards"]>[number]["kind"];
        readonly summary: string;
        readonly summaryTruncated: boolean;
        readonly characters: number;
        readonly goal: string;
        readonly status: "candidate_only";
      }[];
      readonly readableResultIds: readonly string[];
      readonly reusableArtifacts: ConversationWorkingSet["reusableArtifacts"];
      readonly sourceSummaries?: NonNullable<ConversationWorkingSet["evidenceLedger"]>["sourceSummaries"];
      readonly completedStepContexts?: NonNullable<ConversationWorkingSet["completedStepContexts"]>;
      readonly userDecisions?: ConversationWorkingSet["userDecisions"];
    }
  | undefined {
  if (workset === undefined) return undefined;
  const resultCards = workset.resultCards ?? [];
  const boundResultIds = new Set(resultBindings.map(binding => binding.result.resultId));
  const boundCards = resultCards.filter(card => boundResultIds.has(card.result.resultId));
  const historicalResultCandidates = resultCards.flatMap((card, index) => boundResultIds.has(card.result.resultId) ? [] : [{
    candidateId: `result_candidate_${index + 1}`,
    kind: card.kind,
    summary: card.summary,
    summaryTruncated: card.summaryTruncated,
    characters: card.characters,
    goal: card.goal,
    status: "candidate_only" as const,
  }]);
  const readableResultIds = [...boundResultIds].filter(id => readable?.has(id));
  const sourceSummaries = workset.evidenceLedger?.sourceSummaries ?? [];
  const completedStepContexts = workset.completedStepContexts ?? [];
  const userDecisions = workset.userDecisions ?? [];
  if (resultCards.length === 0 && workset.reusableArtifacts.length === 0 && sourceSummaries.length === 0 && completedStepContexts.length === 0 && userDecisions.length === 0) return undefined;
  return {
    schema: "agentloop.conversationReuseContext/v2",
    instruction:
      "Use prepared current-step Result inputs, step contexts, conversation artifacts, and source summaries before re-running equivalent acquisition. resultCards are bound inputs for this step; read omitted content only through readableResultIds. historicalResultCandidates are discovery hints, not current evidence, bindings, read coverage, or reader authorization. A prior result's source lineage is provenance, not an automatic instruction to reacquire it. Step contexts describe completed process boundaries and capability lineage only; they contain no result content and cannot substitute for a ResultBinding. Historical userDecisions describe choices in their original task only. Use them to make a required confirmation informed and concise; they never become this Run's decisionLedger or waive a Skill confirmation. Bind new subjects, periods and requested values from the current task and validate current source definitions; do not reuse old numeric answers for changed parameters.",
    ...(userDecisions.length === 0 ? {} : { userDecisions }),
    ...(boundCards.length === 0 ? {} : { resultCards: boundCards }),
    ...(historicalResultCandidates.length === 0 ? {} : { historicalResultCandidates }),
    readableResultIds,
    reusableArtifacts: workset.reusableArtifacts,
    ...(sourceSummaries.length === 0 ? {} : { sourceSummaries }),
    ...(completedStepContexts.length === 0 ? {} : { completedStepContexts }),
  };
}

function projectToolResult(result: Record<string, unknown> | undefined): {
  readonly resultSchemas: readonly string[];
  readonly evidenceKinds?: {
    readonly satisfied: readonly string[];
    readonly caveated: readonly string[];
    readonly failed: readonly string[];
  };
  readonly artifacts: readonly ProjectedArtifactRef[];
} {
  if (result === undefined) return { resultSchemas: [], artifacts: [] };
  const schemas = new Set<string>();
  const satisfied = new Set<string>();
  const caveated = new Set<string>();
  const failed = new Set<string>();
  const artifacts: ProjectedArtifactRef[] = [];
  collectReceiptProjection(result, schemas, satisfied, caveated, failed, artifacts);
  const evidenceKinds = satisfied.size === 0 && caveated.size === 0 && failed.size === 0
    ? undefined
    : {
      satisfied: [...satisfied].sort(),
      caveated: [...caveated].sort(),
      failed: [...failed].sort(),
    };
  return {
    resultSchemas: [...schemas].sort(),
    ...(evidenceKinds === undefined ? {} : { evidenceKinds }),
    artifacts,
  };
}

function collectReceiptProjection(
  record: Record<string, unknown>,
  schemas: Set<string>,
  satisfied: Set<string>,
  caveated: Set<string>,
  failed: Set<string>,
  artifacts: ProjectedArtifactRef[],
): void {
  addStringField(record.schema, schemas);
  addEvidenceKinds(record.evidenceKinds, satisfied, caveated, failed);
  addArtifactRef(record.artifact, artifacts);
  const evidenceReceipt = asRecord(record.evidenceReceipt);
  if (evidenceReceipt !== undefined) {
    addStringField(evidenceReceipt.schema, schemas);
    addEvidenceKinds(evidenceReceipt.evidenceKinds, satisfied, caveated, failed);
  }
  const artifactReceipt = asRecord(record.artifactReceipt);
  if (artifactReceipt !== undefined) {
    addStringField(artifactReceipt.schema, schemas);
    addEvidenceKinds(artifactReceipt.evidenceKinds, satisfied, caveated, failed);
    addArtifactRef(artifactReceipt.artifact, artifacts);
  }
}

function addStringField(value: unknown, target: Set<string>): void {
  if (typeof value === "string" && value.trim().length > 0) target.add(value);
}

function addEvidenceKinds(
  value: unknown,
  satisfied: Set<string>,
  caveated: Set<string>,
  failed: Set<string>,
): void {
  const record = asRecord(value);
  if (record === undefined) return;
  for (const kind of stringArray(record.satisfied)) satisfied.add(kind);
  for (const kind of stringArray(record.caveated)) caveated.add(kind);
  for (const kind of stringArray(record.failed)) failed.add(kind);
}

function addArtifactRef(value: unknown, artifacts: ProjectedArtifactRef[]): void {
  const record = asRecord(value);
  if (record === undefined || typeof record.path !== "string" || record.path.trim().length === 0) return;
  artifacts.push({
    path: record.path,
    ...(typeof record.bytes === "number" ? { bytes: record.bytes } : {}),
    ...(typeof record.sha256 === "string" && record.sha256.trim().length > 0 ? { sha256: record.sha256 } : {}),
    ...(typeof record.schema === "string" && record.schema.trim().length > 0 ? { schema: record.schema } : {}),
    ...(typeof record.kind === "string" && record.kind.trim().length > 0 ? { kind: record.kind } : {}),
  });
}

function hasStructuredJsonArtifacts(
  bindings: ReturnType<typeof buildStepDependencyContexts>,
): boolean {
  return bindings?.dependencies.some((binding) =>
    binding.evidenceMetadata.some((evidence) =>
      evidence.resultSchemas.includes("agentloop.visibleTableExtraction/v1")
      || evidence.resultSchemas.includes("agentloop.tableExtractionArtifact/v1")
      || evidence.artifacts?.some((artifact) =>
        artifact.schema === "agentloop.tableExtractionArtifact/v1"
        || artifact.path.endsWith(".json")
      ) === true
    )
  ) === true;
}

function parseSourceSummaryCandidate(value: string | undefined): unknown {
  const record = parseJsonRecord(value);
  return record?.schema === "agentloop.sourceSummaryCandidate/v1" ? record : undefined;
}

function parseJsonRecord(value: string | undefined): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function truncateContextText(value: string, maximum: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= maximum ? compact : `${compact.slice(0, maximum - 1)}...`;
}

function stepRequiresRuntimeEvidenceProgress(requiredKinds: readonly EvidenceKind[]): boolean {
  return requiredKinds.some((kind) =>
    SOURCE_RUNTIME_EVIDENCE_KINDS.has(kind)
    || ARTIFACT_RUNTIME_EVIDENCE_KINDS.has(kind)
    || kind === "delivery_receipt"
    || kind === "explicit_caveats"
  );
}

function stepRequiresSourceEvidence(requiredKinds: readonly EvidenceKind[]): boolean {
  return requiredKinds.some((kind) => SOURCE_RUNTIME_EVIDENCE_KINDS.has(kind));
}

function stepRequiresArtifactEvidence(step: ExecutionPlan["steps"][number]): boolean {
  return step.evidenceContract?.requiredKinds.some((kind) => ARTIFACT_RUNTIME_EVIDENCE_KINDS.has(kind)) ?? false;
}

const SOURCE_RUNTIME_EVIDENCE_KINDS = new Set<EvidenceKind>([
  "source_summary",
  "source_urls",
  "schema_summary",
  "record_counts",
  "table_coverage",
  "structured_extraction_artifact",
]);

const ARTIFACT_RUNTIME_EVIDENCE_KINDS = new Set<EvidenceKind>([
  "artifact_path",
  "artifact_non_empty",
  "artifact_openable",
  "format_matches_request",
  "artifact_acceptance",
]);

const DEPENDENCY_TOOL_EVIDENCE_LIMIT = 12;
const STEP_HANDOFF_OBJECTIVE_LIMIT = 600;
const STEP_HANDOFF_NEXT_STEP_LIMIT = 3;
const STEP_HANDOFF_INPUT_LIMIT = 12;
