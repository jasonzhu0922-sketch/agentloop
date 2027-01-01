import { prepareStageRequest, renderSelection } from "../runtime/context-compression/index.ts";
import { createHash } from "node:crypto";
import { requestDecision } from "../runtime/decision-request.ts";
import { compileCurrentWork } from "./current-work.ts";
import { instantiateWorkGraph } from "../runtime/work-graph-identity.ts";
export { instantiateWorkGraph } from "../runtime/work-graph-identity.ts";
export { isGoalExecutionProposal } from "./current-work.ts";
import { resolveCapabilityRequirements } from "./capability-requirements.ts";
import { bindSingleConsumerInputs, planningInputFacts, selectedUploadIds, selectedFiles, directoryBinding } from "./selected-inputs.ts";
import { PLANNING_INPUT_TOOL, requirePlanningInput } from "./planning-input.ts";
import { z } from "zod";
import { canonicalDeliveryPlanScope, canonicalTaskGoal } from "../runtime/canonical-run-state.ts";
import { selectedTurnResults } from "../runtime/runtime-result.ts";
import type { ModelAdapter, ModelInvocation, RuntimeEventSink } from "../runtime/contracts.ts";
import { completeWithStreaming } from "../runtime/model-streaming.ts";
import { renderPromptBlocks } from "../runtime/prompt-sections.ts";
import { preparePlanner } from "./planner-module.ts";
import type { PlannerModule } from "../module-api/planner.ts";
import { GraphDecisionRuntime, planningTurnLimit } from "./planner.ts";
import { methodCapabilities, selectedMethodSkills, skillToolRequirements, unsatisfiedToolCapabilities, uploadInputFacts } from "./step-execution-binding.ts";
import { baseOperationView, planningCapabilityView } from "../tools/tool-catalog-view.ts";
import { isBaseOperation, isMethodCapability } from "./capability-catalog.ts";
import { checkMethods, independentMethods, selectionTool, methodDraft, methodProgress, type MethodDraft, type MethodSelection } from "./method-selection.ts";
import { planDiagnosticAt, type PlanDiagnostic } from "./plan-diagnostics.ts";
import { planningBasisDigest } from "./planning-checkpoint.ts";
import { currentUploadedSourceId } from "../runtime/source-evidence.ts";
import { randomUUID } from "node:crypto";
import { AppError } from "../shared/errors.ts";
import { EVIDENCE_KINDS, type EvidenceKind, type PlanningToolSummary, type PlanProposal, type PlanningDriver, type TaskSpec } from "./contracts.ts";
import type { ProgressivePlanningOptions } from "./progressive-plan.ts";
import { createRunPlanningState } from "./progressive-plan.ts";

/** Run-owned bounded execution; there is one orchestration protocol. */
export interface ExecutionLimits {
  readonly maxRounds: number;
  readonly maxPlanningCalls: number;
  readonly maxStepExecutions: number;
}

export function executionPlanningOptions(options: ExecutionLimits): ProgressivePlanningOptions {
  if (Object.keys(options).some(key => !["maxRounds", "maxPlanningCalls", "maxStepExecutions"].includes(key))) {
    throw new TypeError("Execution limits accept only maxRounds, maxPlanningCalls and maxStepExecutions");
  }
  const planning: ProgressivePlanningOptions = { ...options, policy: "progressive-v1", executionIsolation: "exclusive-storage-v1" };
  createRunPlanningState(planning);
  return planning;
}

const graphRequest = { name: "request_work_graph", description: "Plan independent work with real dependencies or handoffs. Ordinary exploration stays in select_methods.",
  inputSchema: { type: "object", additionalProperties: false, properties: {} } };
const noRoute = { name: "report_unavailable_method", description: "Report an unmet prerequisite and the evidence that no available method or user decision can resolve it.",
  inputSchema: { type: "object", additionalProperties: false, required: ["reason"], properties: { reason: { type: "string", minLength: 1 } } } };
/** The Runtime owns control selection, binding and request accounting. */
export class PlanningRuntime implements PlanningDriver {
  readonly identity: NonNullable<PlanningDriver["identity"]>;
  private readonly module: PlannerModule;
  private readonly model: ModelAdapter;
  private readonly maxPlanningTurns: number;

  constructor(module: PlannerModule, model: ModelAdapter, maxPlanningTurns?: number) {
    this.module = module;
    this.model = model;
    this.maxPlanningTurns = planningTurnLimit(maxPlanningTurns);
    const { id, version, kind } = module.descriptor;
    this.identity = { id, version, kind };
  }

  private async chooseMethods(task: TaskSpec, signal?: AbortSignal, emit?: RuntimeEventSink, checkAccess?: () => Promise<void>) {
    const required = new Set(task.explicitlyRequiredSkillIds ?? []);
    // Host compilers can supply their own closed method selection without a model.
    const fixed = { skillIds: [...required], capabilityIds: [] as string[] };
    if (task.responseOnly) return fixed;
    const { intent } = task.canonicalState;
    const roles = new Map(task.selectedSkillRoles?.map(item => [item.skillId, item.role]));
    const allowed = new Set(task.availableToolNames);
    // A standard SKILL.md has a name and description but no workflow role.
    // Its place in the review catalog permits a choice, never an implicit binding.
    const candidates = task.availableSkills.filter(skill => !required.has(skill.id)
      && !unsatisfiedToolCapabilities(skillToolRequirements(skill), allowed,
        task.availableTools, intent.requiredToolSourceIds).length);
    // Use only live operation declarations. A recovery catalog or a Skill's
    // synthetic evidence capability is not an executable method candidate.
    const bound = new Set(task.availableSkills.filter(skill => required.has(skill.id))
      .flatMap(skill => skill.agentLoop?.requiredToolCapabilities ?? []));
    const tools = (task.availableTools ?? []).filter(tool => allowed.has(tool.name)
      && (!tool.source || !intent.requiredToolSourceIds.length || intent.requiredToolSourceIds.includes(tool.source.id)));
    const requested = resolveCapabilityRequirements(intent.turnResolution?.requiredCapabilityReferences ?? [], [], tools);
    const namedSources = new Set(tools.flatMap(tool => requested.toolNames.includes(tool.name) && tool.source ? [tool.source.id] : []));
    // A user-constrained source with one operation and one declared method
    // has no alternative for the planner to compare.
    for (const sourceId of intent.requiredToolSourceIds) {
      if (namedSources.has(sourceId)) continue;
      const options = tools.filter(tool => tool.source?.id === sourceId);
      if (options.length !== 1) continue;
      const choices = options[0]!.capabilities?.filter(c => isMethodCapability(c.id)) ?? [];
      if (choices.length !== 1 || bound.has(choices[0]!.id)) continue;
      fixed.capabilityIds.push(choices[0]!.id);
      bound.add(choices[0]!.id);
    }
    const alternatives = tools.filter(tool => !isBaseOperation(tool) && !requested.toolNames.includes(tool.name) && !(tool.source && namedSources.has(tool.source.id)));
    const outstandingTargets = canonicalDeliveryPlanScope(task.canonicalState, task.targetScopeIds).outstandingTargets;
    const artifactTargets = outstandingTargets.filter(target => target.surface === "workspace_artifact")
      .flatMap(target => Array.from({ length: target.expectedCount }, (_, index) => ({ ...target, id: `${target.targetId}.${index + 1}` })));
    const { methods: offered, operations: skillOperations } = methodCapabilities(alternatives,
      [...candidates, ...task.availableSkills.filter(skill => required.has(skill.id))], task.sources, artifactTargets);
    const methods = offered.filter(c => !bound.has(c.id));
    const capabilities = planningCapabilityView(methods, alternatives, false)
      .map(({ id, category, label, description, produces, sourceIds, operations }) =>
        ({ id, category, label, description, produces, sourceIds, operations,
          constraints: skillOperations.find(operation => operation.id === id)?.constraints }));
    const ids = { skillIds: candidates.map(c => c.id), capabilityIds: capabilities.map(c => c.id) };
    const bindings = { skillIds: fixed.skillIds.filter(id => task.availableSkills.some(s => s.id === id)),
      capabilityIds: [...bound].filter(id => tools.some(t => t.capabilities?.some(c => c.id === id))) };
    const selected = (choice: Partial<MethodSelection>) => ({
      skillIds: selectedMethodSkills([...required, ...choice.skillIds ?? []], choice.capabilityIds ?? [], skillOperations),
      capabilityIds: [...fixed.capabilityIds, ...choice.capabilityIds ?? []],
    });
    const proposal = task.proposedMethods && checkMethods(task.proposedMethods, ids, bindings);
    if (!task.stoppedMethods && proposal && !proposal.diagnostics.length) return selected(proposal.candidate);
    if (!task.stoppedMethods && !proposal && !candidates.length && !capabilities.length) return fixed;

    const baseOperations = baseOperationView(tools, intent.turnResolution?.mode === "reply");
    const authority = task.userAuthority;
    const resolution = intent.turnResolution;
    const inputs = uploadInputFacts((task.sources ?? []).filter(source =>
      !resolution || selectedUploadIds(resolution)!.includes(source.id)), tools);
    const readable = inputs.filter(item => item.extractedText === "readable");
    const advisory = task.planningExtensionContexts?.filter(context => context.advisory);
    const facts = {
      ...(advisory?.length ? { advisory } : {}),
      requiredSources: intent.requiredToolSourceIds, requiredOperations: requested.toolNames,
      ...planningInputFacts(task),
      gaps: task.canonicalState.gaps.filter(gap => gap.status === "open"),
      goal: canonicalTaskGoal(intent), constraints: resolution?.userConstraints,
      ...(resolution?.requirements?.length && { requirements: resolution.requirements }),
      amendments: authority?.amendments, answers: authority?.humanLoopAnswers, decisions: authority?.decisionLedger,
      ...(inputs.length ? { inputs } : {}),
      ...(readable.length ? { inputAccess: "Execution can read extracted text directly with no additional selection. These are metadata only. Extraction does not guarantee images, tables or layout." } : {}),
      targets: outstandingTargets.map(({ targetId, purpose, kind, surface, format, expectedCount, ifMatches, noMatch }) => {
          const member = intent.understanding.deliverables?.find(item => item.targetId === targetId);
          return { targetId, purpose, kind, surface, format, expectedCount, ifMatches, ...(noMatch && { verifiedNoMatch: true }),
            ...(member && member.surface === "workspace_artifact" && { action: member.action }) };
        }),
      required: { skillIds: fixed.skillIds, capabilityIds: [...bound] },
      baseOperations, capabilities,
      availability: task.planningExtensionContexts?.find(context => !context.advisory && context.kind === "capability_availability")?.content,
      skills: candidates.map(({ id, name, description, agentLoop }) => ({
        id, name, description, role: roles.get(id), requires: agentLoop?.requiredToolCapabilities, intentExamples: agentLoop?.intentExamples,
      })),
    };
    const counts = { fixedSkillCount: required.size, fixedCapabilityCount: bound.size,
      availableSkillCount: candidates.length, availableCapabilityCount: capabilities.length };
    const unavailable = inputs.length ? { ...noRoute, inputSchema: { ...noRoute.inputSchema,
      properties: { ...noRoute.inputSchema.properties, missingTextReaderFor: { type: "string", enum: inputs.map(item => item.id),
        description: "Only if the obstacle is absence of a reader for already extracted text, identify that input." } } } } : noRoute;
    let readerClarified = false;
    let feedback: string | undefined;
    let draft: MethodDraft | undefined;
    let start = 0;
    let digest: string | undefined;
    const basis = () => digest ??= "methods/v1:" + planningBasisDigest(task);
    // A new Step or Round cannot count the same input preparation as progress.
    // The existing admission and dispatch gates still own permissions and receipts.
    const independentWork = (work: MethodSelection) => {
      if (!resolution || task.planningPurpose || task.priorRoundResult || task.roundResultBindings?.length) return;
      const refs = selectedTurnResults(resolution);
      if (refs.length && refs.every(ref =>
        task.conversationWorkingSet?.resultCards?.some(card => card.result.resultId === ref.resultId && card.payloadSha256))) {
        return "prepare_bound_results";
      }
      if (readable.some(item => selectedUploadIds(resolution)?.includes(item.id))) return "read_selected_upload";
      if (selectedFiles(resolution).some(({ file: item }) => item.sha256 || item.kind === "prior_artifact" && item.directoryVersion)) return "prepare_bound_artifact";
      if (requested.toolNames.length || work.capabilityIds.length) return "use_bound_operation";
      if (work.skillIds.length) return "prepare_bound_skill";
    };
    const stop = async (reason: "no_progress" | "correction_budget", issues: readonly PlanDiagnostic[], stopped = draft) => {
      const retained = stopped ? independentMethods(stopped) : {};
      const work = selected(independentMethods(checkMethods(retained, ids, bindings)));
      const next = independentWork(work);
      if (next) {
        await emit?.({ type: "planning.methods.deferred", data: { reason, next,
          retainedSkills: work.skillIds.length, retainedCapabilities: work.capabilityIds.length } });
        return work;
      }
      const detail = issues.length ? issues.map(d => d.path + " " + d.expected).join("; ") : "Method selection budget exhausted";
      throw new AppError("PLAN_NOT_ADMITTED", "select_methods: " + detail, 422,
        { initialPlanningTechnicalFailure: true, initialPlanningReason: reason, stage: "method_selection", planDiagnostics: issues });
    };
    if (task.stoppedMethods) return stop(task.stoppedMethods.reason, task.stoppedMethods.diagnostics, task.stoppedMethods);
    const consider = async (result: ReturnType<typeof checkMethods>, turn: number, runtimeContextId?: string,
      stopped?: "no_progress" | "correction_budget") => {
      const { candidate, diagnostics, redundant } = result;
      const next = methodDraft(result, draft);
      const { revision, diagnostics: issues } = next;
      const previous = draft?.remainingConflicts ?? 0;
      const progress = !stopped && !!draft && methodProgress(draft, next);
      const reason = stopped ?? (!diagnostics.length ? "valid" : draft && !progress ? "no_progress"
        : turn >= this.maxPlanningTurns ? "correction_budget" : "correct_selection");

      await emit?.({ type: diagnostics.length ? "planning.draft.rejected" : "planning.draft.received",
        data: { purpose: "method_selection", turn, runtimeContextId, ...counts, revision, reason,
          basisDigest: basis(), privatePlanDraft: candidate, diagnostics: issues, redundant,
          conflictCounts: next.conflictCounts, remainingConflicts: diagnostics.length, resolvedConflicts: progress ? previous - diagnostics.length : 0, progress } });
      if (!diagnostics.length) return selected(candidate);
      if (reason === "no_progress" || reason === "correction_budget") return stop(reason, issues, next);
      draft = next;
    };
    const saved = task.planningCheckpoint;
    if (saved?.methodSelection) {
      const sameBasis = saved.basisDigest === basis();
      if (sameBasis) start = Math.max(saved.dispatchedTurn ?? 0, saved.methodSelection.turn);
      const checked = sameBasis && saved.candidate !== undefined && checkMethods(saved.candidate, ids, bindings);
      // An over-limit rejected array can still be invalid in the checkpoint.
      // It must not reset the budget or invalidate a closed sibling.
      const reused = !!checked && checked.diagnostics.every(issue => issue.allowedPaths.length > 0
        && issue.allowedPaths.every(key => saved.diagnostics.some(d => d.allowedPaths.includes(key))));
      await emit?.({ type: "planning.draft.checkpoint", data: { purpose: "method_selection", reused,
        reason: reused ? "same_decision_basis" : "decision_basis_changed", revision: saved.revision } });
      if (checked && reused) {
        draft = { candidate: checked.candidate, diagnostics: saved.diagnostics, revision: saved.revision,
          remainingConflicts: saved.methodSelection.remainingConflicts, conflictCounts: saved.methodSelection.conflictCounts };
        if (saved.methodSelection.stop) return stop(saved.methodSelection.stop, saved.diagnostics);
        if (!saved.diagnostics.length) return selected(checked.candidate);
      }
    }
    if (!draft && proposal) await consider(proposal, 0);
    await emit?.({ type: "planning.started", data: { ...counts, baseOperationCount: baseOperations.length,
      availableToolCount: alternatives.filter(tool => tool.capabilities?.some(c => ids.capabilityIds.includes(c.id))).length, maxPlanningTurns: this.maxPlanningTurns } });
    for (let turn = start + 1; turn <= this.maxPlanningTurns; turn++) {
      const selectMethods = selectionTool(ids, draft);
      const canRequestGraph = !draft && turn < this.maxPlanningTurns;
      const controls = draft ? [selectMethods] : [selectMethods, PLANNING_INPUT_TOOL, ...(canRequestGraph ? [graphRequest] : []), unavailable];
      const correction = draft ?? (feedback ? { diagnostics: [feedback] } : undefined);
      const context = renderPromptBlocks([{ key: "runtime.base", ...renderSelection({ ...facts, correction },
        ["goal","constraints","requirements","amendments","answers","decisions","targets","required","inputs","capabilities","skills","gaps","correction"]) }]);
      const prepared = preparePlanner(this.module, task, "methods", facts, draft ?? (feedback ? { feedback } : undefined));
      if (prepared.kind === "proposal") {
        const checked = checkMethods(prepared.proposal, ids, bindings);
        if (checked.diagnostics.length) throw new AppError("PLANNING_ERROR", "Invalid fixed method selection", 422,
          { planDiagnostics: checked.diagnostics, initialPlanningTechnicalFailure: true });
        return selected(checked.candidate);
      }
      const selectionInstructions = renderPromptBlocks([{ key: "plan.methods", stability: "stable",
        content: prepared.prompt.instructions }]);
      const invocation: ModelInvocation = {
        runId: task.runId, phase: "planning", plannerRequest: true,
        systemPrompt: selectionInstructions.content, systemPromptSections: selectionInstructions.promptSections,
        runtimeContext: { id: randomUUID(), phase: "planning", ...context },
        messages: [{ role: "user", content: authority?.originalUserInput ?? intent.userInput }],
        tools: controls, toolChoice: "required", maxOutputTokens: Math.min(2048, this.model.limits.maxOutputTokens),
      };
      const base = { phase: "planning", purpose: "method_selection", turn, runtimeContextId: invocation.runtimeContext!.id };
      const model = this.model;
      const response = await requestDecision(signal, emit,
        { type: "planning.turn.started", data: { ...base, basisDigest: basis(), toolCount: controls.length, messageCount: 1 } },
        async () => emit ? completeWithStreaming({ model, invocation, signal, emit, base, responseVisibility: "internal" })
          : model.complete(await prepareStageRequest(model,invocation,signal), signal), checkAccess);
      await emit?.({ type: "planning.turn.completed", data: { ...base, finishReason: response.finishReason, toolCallCount: response.toolCalls.length } });
      const [call] = response.toolCalls;
      const complete = response.finishReason !== "length" && response.finishReason !== "error" && response.toolCalls.length === 1;
      if (complete && call?.name === selectMethods.name) {
        const result = await consider(checkMethods(call.arguments, ids, bindings, draft), turn, base.runtimeContextId);
        if (result) return result;
        continue;
      }
      let message = "Submit exactly one complete planning control from the current schema.";
      if (!draft && complete && call?.name === PLANNING_INPUT_TOOL.name) {
        try { requirePlanningInput(call.arguments, "plan", task); }
        catch (error) {
          if (!(error instanceof AppError) || error.details?.materialRequestRejected !== true) throw error;
          message = error.message;
          if (!feedback && turn < this.maxPlanningTurns) { feedback = message; continue; }
        }
      }
      else if (canRequestGraph && complete && call?.name === graphRequest.name && z.strictObject({}).safeParse(call.arguments).success) {
        const checkpoint = { schema: "agentloop.planningCheckpoint/v1" as const, revision: turn,
          basisDigest: planningBasisDigest(task), candidate: undefined, diagnostics: [], feedback: "", graphRequested: true as const };
        await emit?.({ type: "planning.graph.requested", data: { ...base, basisDigest: checkpoint.basisDigest } });
        return { graph: true as const, checkpoint };
      }
      else if (!draft && complete && call?.name === noRoute.name) {
        const report = z.strictObject({ reason: z.string().trim().min(1).max(4000),
          missingTextReaderFor: z.string().optional() }).safeParse(call.arguments);
        if (!report.success) message = "Identify the unmet prerequisite and evidence.";
        else {
          const { reason, missingTextReaderFor } = report.data;
          const source = readable.find(item => item.id === missingTextReaderFor);
          if (!source) {
            throw new AppError("PLAN_NOT_ADMITTED", reason, 422, { reason: "no_feasible_method", missingTextReaderFor });
          }
          message = "The selected input " + source.id + " already has an authorized reader for "
            + source.chunkCount + " extracted text chunks. Reconsider only the remaining need.";
          if (!readerClarified && turn < this.maxPlanningTurns) {
            readerClarified = true;
            feedback = message;
            continue;
          }
        }
      }
      if (draft || feedback || turn === this.maxPlanningTurns) {
        // A malformed final control must consume the same checkpoint as a
        // rejected array, without promoting any of its unverified contents.
        const rejected = checkMethods(undefined, ids, bindings, draft);
        rejected.diagnostics[0] = { ...planDiagnosticAt([], undefined, message), allowedPaths: [] };
        const result = await consider(rejected, turn, base.runtimeContextId, draft || feedback ? "no_progress" : "correction_budget");
        if (result) return result;
      }
      feedback = message;
    }
    return stop("correction_budget", draft?.diagnostics ?? []);
  }

  async plan(task: TaskSpec, signal?: AbortSignal, emit?: RuntimeEventSink, checkAccess?: () => Promise<void>): Promise<PlanProposal> {
    if (task.canonicalState.executionProtocol?.orchestration !== "goal-execution-v1") {
      throw new AppError("PLAN_NOT_ADMITTED", "Current work requires goal-execution-v1 Run authority", 409);
    }
    const saved = task.planningCheckpoint;
    const resumeGraph = saved && !saved.methodSelection && saved.basisDigest === planningBasisDigest(task);
    const selected = new Set(selectedTurnResults(task.canonicalState.intent.turnResolution).map(ref => ref.resultId));
    const unallocatedRoundInputs = (task.priorRoundResult?.resultRefs.length ?? 0) > 1
      && task.priorRoundResult!.resultRefs.some(ref => !selected.has(ref.resultId));
    const graph = unallocatedRoundInputs || !this.module.descriptor.purposes.includes("methods") || task.planningPurpose === "work_transition" || task.planningPurpose === "revision" || resumeGraph;
    const selection = graph ? { graph: true, checkpoint: saved } : await this.chooseMethods(task, signal, emit, checkAccess);
    if ("graph" in selection) {
      return new GraphDecisionRuntime(this.module, this.model, { maxPlanningTurns: this.maxPlanningTurns })
        .plan({ ...task, planningCheckpoint: selection.checkpoint }, signal, emit, checkAccess);
    }
    const targets = canonicalDeliveryPlanScope(task.canonicalState, task.targetScopeIds).outstandingTargets
      .map(target => target.targetId);
    if (!targets.length) throw new AppError("PLAN_NOT_ADMITTED", "Current work requires an open target", 409);
    const resolution = task.canonicalState.intent.turnResolution;
    const { skillIds, capabilityIds } = selection;
    const sourceIds = task.canonicalState.intent.requiredToolSourceIds;
    const goal = canonicalTaskGoal(task.canonicalState.intent);
    return instantiateWorkGraph(bindSingleConsumerInputs(compileCurrentWork({ goal, targets, skillIds, capabilityIds, directories: [], sourceIds, uploads: [], refs: [],
      executionContexts: task.executionContexts }), resolution, task.priorRoundResult));
  }
  async repair(task: TaskSpec, failure: Parameters<NonNullable<PlanningDriver["repair"]>>[1],
    signal?: AbortSignal, emit?: RuntimeEventSink, checkAccess?: () => Promise<void>): Promise<PlanProposal> {
    if (failure.draftRevision && failure.draft !== undefined && this.module.descriptor.purposes.includes("work_graph")) {
      return new GraphDecisionRuntime(this.module, this.model, { maxPlanningTurns: this.maxPlanningTurns })
        .repair(task, failure, signal, emit, checkAccess);
    }
    throw new AppError("PLAN_NOT_ADMITTED", failure.feedback, 422,
      { initialPlanningTechnicalFailure: true, reason: "current_work_compilation_failed" });
  }
}

/** Only committed successful invocations present in this candidate's actual evidence
 * can establish source use. A Plan binding or a sourceId printed in output cannot. */
export function missingGoalExecutionSources(
  required: readonly string[],
  evidence: readonly Pick<import("../runtime/contracts.ts").AgentLoopToolEvidence, "toolCallId" | "toolName" | "isError" | "resultRef">[],
  actions: readonly Pick<import("../runtime/runtime-action-repository.ts").RuntimeActionRecord, "kind" | "state" | "metadata" | "resultRef">[],
): string[] {
  const observations = evidence.filter(item => !item.isError && item.resultRef !== undefined);
  const observed = new Set(actions.flatMap(action => {
    const method = action.metadata.methodBinding as { schema?: string; toolSourceId?: string } | undefined;
    return action.kind === "tool_call" && action.state === "succeeded"
      && typeof action.metadata.toolCallId === "string" && typeof action.resultRef === "string"
      && observations.some(item => item.toolCallId === action.metadata.toolCallId && item.toolName === action.metadata.toolName
        && item.resultRef!.resultId === action.resultRef)
      && method?.schema === "agentloop.actionMethodBinding/v1" && typeof method.toolSourceId === "string"
      ? [method.toolSourceId] : [];
  }));
  return required.filter(id => !observed.has(id));
}


/** Explicit user methods are fulfilled by committed Runtime receipts, never a
 * proposed binding or answer text. This check belongs outside result assessment. */
export function missingRequiredToolInvocations(required: readonly string[],
  actions: readonly Pick<import('../runtime/runtime-action-repository.ts').RuntimeActionRecord, 'id' | 'kind' | 'state' | 'metadata' | 'resultRef'>[],
): string[] {
  const observed = new Set(actions.flatMap(action => {
    const result = action.metadata.runtimeResult as Partial<import('../runtime/runtime-result.ts').RuntimeResultRecord> | undefined;
    const outcome = action.metadata.toolOperationOutcome as {status?: string} | undefined;
    return action.kind === 'tool_call' && action.state === 'succeeded' && outcome?.status === 'succeeded'
      && result?.schema === 'agentloop.runtimeResult/v1' && result.ref?.resultId === action.resultRef
      && result.producer?.actionId === action.id && result.producer?.toolName === action.metadata.toolName
      && result.producer?.toolCallId === action.metadata.toolCallId && typeof action.metadata.toolName === 'string'
      ? [action.metadata.toolName] : [];
  }));
  return required.filter(name => !observed.has(name));
}


/** Stage projection of the same committed Result/Action facts. No receipt is
 * inferred from a leaf role, a method's potential sources or answer text. */
export function reusableResultEvidence(records: readonly import('../runtime/runtime-result.ts').RuntimeResultRecord[],
  evidence: readonly import('../runtime/contracts.ts').AgentLoopToolEvidence[],
  actions: readonly import('../runtime/runtime-action-repository.ts').RuntimeActionRecord[], tools: readonly PlanningToolSummary[],
  uploads: readonly import("../runtime/contracts.ts").UploadedSourceSummary[] = []) {
  const direct = new Map<string, { evidenceKinds: EvidenceKind[]; toolSourceIds: string[]; uploadedSourceId?: string }>();
  for (const record of records) {
    if (record.kind !== 'tool' || !record.producer.toolName
      || createHash("sha256").update(record.payload.content).digest("hex") !== record.payload.sha256) continue;
    const action = actions.find(item => item.id === record.producer.actionId && item.runId === record.producer.runId && item.resultRef === record.ref.resultId
      && (item.metadata.runtimeResult as import('../runtime/runtime-result.ts').RuntimeResultRecord | undefined)?.payload.sha256 === record.payload.sha256);
    if (!action || missingRequiredToolInvocations([record.producer.toolName],[action]).length) continue;
    const kinds = [...new Set(evidence.filter(item => !item.isError && item.toolName === record.producer.toolName
      && item.toolCallId === record.producer.toolCallId && item.resultRef?.resultId === record.ref.resultId)
      .flatMap(item => item.admittedEvidenceKinds ?? []).filter((kind): kind is EvidenceKind => (EVIDENCE_KINDS as readonly string[]).includes(kind)))];
    const source = (action.metadata.methodBinding as {schema?:string;toolSourceId?:string}|undefined);
    const sourceId = source?.schema === 'agentloop.actionMethodBinding/v1' ? source.toolSourceId : undefined;
    const current = tools.find(tool => tool.name === record.producer.toolName);
    if (!current || current.source?.id !== sourceId) continue;
    const declared = new Set(current.capabilities?.flatMap(capability => capability.producesEvidenceKinds ?? []));
    const applicable = kinds.filter(kind => !sourceId || declared.has(kind));
    const uploadedSourceId = currentUploadedSourceId(record.producer.toolName, record.payload.content, uploads);
    if (applicable.length) direct.set(record.ref.resultId, { evidenceKinds: applicable, toolSourceIds: sourceId ? [sourceId] : [],
      ...(uploadedSourceId ? { uploadedSourceId } : {}) });
  }
  return records.flatMap(record => {
    // Lineage alone never attests which bytes a derivative used. Select the
    // original receipt as an input, or use the derivative's own attestation.
    const proof = direct.get(record.ref.resultId);
    return proof ? [{ result: record.ref, ...proof }] : [];
  });
}
