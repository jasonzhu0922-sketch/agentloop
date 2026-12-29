import { completeWithRequestTelemetry } from "./model-streaming.ts";
import { bindUserConstraints, currentUserClauses, inheritedConstraintClauses } from "./resolver-constraints.ts";
import { resolverCorrectionTool, applyResolverFieldEdits } from "./resolver-edits.ts";
import { planDiagnosticAt, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import { inputUseKeys } from "../planning/selected-inputs.ts";
import { selectedTurnResults } from "./runtime-result.ts";
import { isDeepStrictEqual } from "node:util";
import { bindHistory, historyChoices, resolverInputs, priorGoalView } from "./resolver-history.ts";
import { resolverFixedPeriodChoices } from "./runtime-clock.ts";
import { mergeTemporalRoles, parseResolverTimeRequirements, prepareResolverTimeRequirements } from "./resolver-time-requirements.ts";
import type { ConversationWorkingSet, ConversationTurnResolution, RequiredCapabilityReference } from "../planning/contracts.ts";
import { uploadChoices, type TurnUploadCatalog } from "./turn-uploads.ts";
import { prepareResolver, type ResolverDecisions } from "./resolver-module.ts";
import { checkDecisionCancellation, requestDecision } from "./decision-request.ts";
import type { ModelAdapter, ModelMessage, RuntimeEvent, RuntimeEventSink } from "./contracts.ts";
import type { CanonicalRunState } from "./canonical-run-state.ts";
import type { RunInputMessage } from "./run-input-repository.ts";
import { AppError } from "../shared/errors.ts";
import { runInputControl } from "./run-input-control.ts";
import { methodGroundingDiagnostics } from "./resolver-methods.ts";
import { resolveTaskIntent } from "./conversation-task-intent.ts";
import { assembleStageContext } from "./stage-context-assembly.ts";
import { bindNativeContextSources } from "./context-presentation.ts";
import { renderPromptBlocks } from "./prompt-sections.ts";
import { encodeSelectedContext } from "./selected-context-encoding.ts";

export interface RunInputDecision {
  readonly kind: "answer" | "amend" | "clarify" | "cancel";
  readonly explanation: string;
  readonly effectiveGoal?: string;
  readonly userConstraints?: readonly string[];
  readonly taskIntent?: unknown;
  readonly detachPriorGoal?: true;
  readonly requiredCapabilityReferences?: readonly RequiredCapabilityReference[];
  readonly selection?: Pick<ConversationTurnResolution, "inputs">;
  readonly time?: ReturnType<typeof prepareResolverTimeRequirements>;
}

/** Semantic decisions only. This call cannot execute Tools or grant permissions. */
export async function decideRunInput(input: {
  conditionalDelivery?: boolean;
  decisions: ResolverDecisions;
  started?: RuntimeEvent;
  emit?: RuntimeEventSink;
  model: ModelAdapter;
  message: RunInputMessage;
  requestId?: string;
  state?: CanonicalRunState;
  evidence: unknown;
  uploads?: TurnUploadCatalog;
  submissionRunIds?: Readonly<Record<string, readonly string[]>>;
  workset?: ConversationWorkingSet;
  discovery?: import("./conversation-history-discovery.ts").ConversationHistoryDiscovery;
  directories?: readonly { id: string; name: string }[];
  signal?: AbortSignal;
  feedback?: readonly { feedback: string; decision?: unknown; diagnostics?: readonly PlanDiagnostic[] }[];
}): Promise<RunInputDecision> {
  const { text: _text, ...messageIdentity } = input.message;
  const state = input.state;
  const previous = state?.intent.turnResolution;
  const currentClauses = currentUserClauses([input.message.text]);
  const inheritedClauses = inheritedConstraintClauses("current", previous?.userConstraints);
  // Preserve user authority and all progress (including closed gaps). The
  // interpretation is replaceable. Do not repeat it via task understanding,
  // planning policy and the derived execution graph.
  const facts = state ? {
    revision: state.revision, phase: state.phase,
    priorUserMessages: state.intent.userInput,
    currentTask: previous && {
      effectiveGoal: previous.effectiveGoal, inheritedConstraintClauses: inheritedClauses,
      deliveryInventory: previous.taskIntent?.deliverables, operation: previous.taskIntent?.operation, requiresExecution: previous.taskIntent?.requiresExecution, inputs: previous.inputs, temporalScope: previous.temporalScope,
      recurringTime: previous.recurringTime, pendingTemporalRequirements: previous.pendingTemporalRequirements,
      temporalRoles: previous.temporalRoles, requiredCapabilityReferences: previous.requiredCapabilityReferences,
      requiredToolSourceIds: state.intent.requiredToolSourceIds,
    },
    targets: state.targets, steps: state.steps, gaps: state.gaps,
  } : undefined;
  const uploads = input.uploads ?? [];
  const choices = uploadChoices(uploads);
  const directories = input.directories ?? [];
  const { files, goals, results, workspace } = historyChoices(input.workset);
  const fixedPeriods = resolverFixedPeriodChoices([input.message.text]);
  const control = runInputControl(choices, { files: new Set(files.keys()), goals: new Set(goals.keys()),
    results: new Set(results.keys()), workspace: new Set(workspace.keys()) }, directories.map(d => d.id), !!previous?.targetRunId,
    uploadChoices(uploads.filter(s => s.attachedToThisRun)), currentClauses.map(clause => clause.id), input.conditionalDelivery, fixedPeriods);
  const currentUserMessage: ModelMessage = { role: "user", content: input.message.text };
  const declarations = assembleStageContext({ scope: { runId: input.message.runId, messageId: input.message.id,
    messageSeq: input.message.seq, canonicalRevision: input.state?.revision, phase: "run_input" }, required: [
    { key: "messageText", sourceId: "run-input:exact-user-message", role: "input", carrier: "native", value: input.message.text },
    { key: "currentUserClauses", sourceId: "run-input:currentUserClauses", role: "constraints", value: currentClauses },
    { key: "priorGoalCandidates", sourceId: "run-input:priorGoalCandidates", role: "input",
      value: priorGoalView(input.workset, uploads, input.submissionRunIds ?? {}, directories) },
    { key: "inputCandidates", sourceId: "run-input:inputCandidates", role: "candidate", value: resolverInputs(input.workset, uploads, directories) },
    { key: "canonicalState", sourceId: "run-input:current-canonical-facts", role: "facts", value: facts, optional: true },
    { key: "validationFeedback", sourceId: "run-input:current-diagnostics", role: "unresolved", value: input.feedback ?? [] },
  ], advisoryKeys: ["resolverKnowledge"], supporting: {
    ...(input.decisions.resolverKnowledge && { resolverKnowledge: input.decisions.resolverKnowledge }),
    persistedEvidence: input.evidence, message: messageIdentity } });
  const selected = declarations.view;
  bindNativeContextSources(currentUserMessage, declarations.nativeSources);
  checkDecisionCancellation(input.signal);
  const prepared = prepareResolver(input.decisions.resolver, { purpose: "run_input",
    userText: input.message.text, facts: selected, hasHistory: !!state, historyReviewOnly: false, reconstructing: false },
    input.feedback?.at(-1) && { feedback: input.feedback.at(-1)!.feedback, candidate: input.feedback.at(-1)!.decision });
  const last = input.feedback?.at(-1);
  const correction = last?.decision && last.diagnostics?.length && last.diagnostics.every(d => d.pointer.startsWith("/timeRequirements/"))
    ? { candidate: last.decision, diagnostics: last.diagnostics, revision: input.message.seq, basis: input.message.id } : undefined;
  const tool = correction ? { ...resolverCorrectionTool(correction, control.tool.inputSchema), name: control.tool.name } : control.tool;
  const submit = async () => {
    if (prepared.kind === "proposal") return prepared.proposal.arguments;
    const steeringInstructions = renderPromptBlocks([{ key: "resolver.steer", stability: "stable", content: prepared.prompt.instructions }]);
    const response = await requestDecision(input.signal, input.emit, input.started ??
      { type: "run.input.decision_attempt_started", data: { messageId: input.message.id, requestId: input.requestId } },
      () => completeWithRequestTelemetry({
        model: input.model, emit: input.emit ?? (() => {}), signal: input.signal,
        base: { phase: "planning", purpose: "run_input", requestId: input.requestId, messageId: input.message.id },
        invocation: {
          runId: input.message.runId,
          phase: "planning",
          systemPrompt: steeringInstructions.content, systemPromptSections: steeringInstructions.promptSections,
          runtimeContext: { id: input.requestId ?? `${input.message.runId}:input:${input.message.seq}`, phase: "planning",
            ...renderPromptBlocks([{ key: "runtime.base", content: JSON.stringify(encodeSelectedContext(selected, declarations.primaryKeys).view),
              contextNeeds: declarations.needs, contextSources: declarations.sources }]) },
          messages: [currentUserMessage],
          tools: [tool], toolChoice: { name: tool.name },
        },
      }));
    const call = response.toolCalls[0];
    if (response.finishReason === "length" || response.finishReason === "error" || response.toolCalls.length !== 1 || call?.name !== control.tool.name)
      throw new AppError("PLANNING_ERROR", "Input decision must be one complete structured response", 422,
        correction && { decision: correction.candidate, planDiagnostics: correction.diagnostics });
    if (!correction) return call.arguments;
    try { return applyResolverFieldEdits(correction, call.arguments); }
    catch (error) {
      throw new AppError("PLANNING_ERROR", error instanceof Error ? error.message : "Invalid field edit", 422,
        { decision: correction.candidate, planDiagnostics: correction.diagnostics });
    }
  };
  const candidate = await submit();
  checkDecisionCancellation(input.signal);
  const draft = control.parse(candidate);
  if (draft.kind !== "amend") return { kind: draft.kind === "progress_question" ? "answer" : draft.kind, explanation: draft.explanation };
  const { inputs, timeRequirements, userConstraints, goalChange, ...changes } = draft;
  const { constraints, diagnostics: unsupportedConstraints } = bindUserConstraints(userConstraints, currentClauses, inheritedClauses);
  const value = { ...changes, effectiveGoal: goalChange?.outcome.trim() ?? previous?.effectiveGoal ?? state?.intent.understanding?.task ?? "",
    userConstraints: constraints };
  if (unsupportedConstraints.length) throw new AppError("PLANNING_ERROR", unsupportedConstraints[0]!.expected, 422,
    { decision: draft, planDiagnostics: unsupportedConstraints });
  if (goalChange) {
    const added = new Set(Array.isArray(userConstraints) ? userConstraints.filter(edit => edit.op === "add").map(edit => edit.id) : []);
    const index = goalChange.clauseIds.findIndex(id => added.has(id) || !currentClauses.some(clause => clause.id === id));
    if (index >= 0) {
      const issue = planDiagnosticAt(["goalChange", "clauseIds", index], goalChange.clauseIds[index],
        "Use the clause for the outcome change or for the constraint edit. If it only changes presentation or execution conditions, omit goalChange.");
      throw new AppError("PLANNING_ERROR", issue.expected, 422, { decision: draft, planDiagnostics: [issue] });
    }
  }
  const understanding = state?.intent.understanding;
  const existingIntent = previous?.taskIntent ?? (understanding?.deliverables?.length ? {
    schema: "agentloop.conversationTaskIntent/v1" as const, operation: understanding.operation,
    requiresExecution: true, deliverables: understanding.deliverables,
  } : understanding?.deliverable.surface === "conversation" ? resolveTaskIntent({ fileRequests: [],
    operation: understanding.operation }, "execute", understanding.task).intent : undefined);
  const needsExecution = existingIntent?.requiresExecution || value.taskIntent !== undefined || !!value.requiredCapabilityReferences?.length
    || (inputs !== undefined && inputs !== "keep");
  const { intent, diagnostics } = resolveTaskIntent(value.taskIntent, needsExecution ? "execute" : "reply", value.effectiveGoal, {
    prior: existingIntent, conditionalDelivery: input.conditionalDelivery, userTexts: [input.message.text], inheritOmitted: true,
  });
  if (intent && value.requiredCapabilityReferences !== undefined) diagnostics.push(...methodGroundingDiagnostics(
    value.requiredCapabilityReferences, intent, [input.message.text], previous?.requiredCapabilityReferences ?? [],
    value.requiredCapabilityReferences.map(method => ({ ...method })), value.taskIntent));
  if (!intent || diagnostics.length) throw new AppError("PLANNING_ERROR",
    diagnostics.map(diagnostic => diagnostic.expected).join("\n") || "An amendment must preserve or replace the delivery inventory.",
    422, { decision: draft, planDiagnostics: diagnostics });
  let time: RunInputDecision["time"];
  if (timeRequirements) {
    if (!state?.intent.runtimeClock) throw new AppError("PLANNING_ERROR", "A time revision requires the Run clock", 422,
      { initialPlanningTechnicalFailure: true, decision: draft });
    const parsed = parseResolverTimeRequirements(timeRequirements, state.intent.runtimeClock,
      intent.deliverables.filter(file => file.surface === "workspace_artifact").map(file => file.targetId), false, fixedPeriods);
    if (parsed.diagnostics.length) throw new AppError("PLANNING_ERROR",
      parsed.diagnostics.map(d => d.path + ": " + d.expected).join("\n"), 422, {
        decision: draft, planDiagnostics: parsed.diagnostics,
        ...(parsed.diagnostics.some(d => !d.allowedPaths.length) && { initialPlanningTechnicalFailure: true }),
      });
    const ungrounded = parsed.requirements.findIndex(item => !input.message.text.includes(item.expression));
    if (ungrounded >= 0) {
      const issue = planDiagnosticAt(["timeRequirements", ungrounded, "expression"], parsed.requirements[ungrounded]!.expression,
        "Quote the changed condition from the current user message.");
      throw new AppError("PLANNING_ERROR", issue.expected, 422, { decision: draft, planDiagnostics: [issue] });
    }
    time = prepareResolverTimeRequirements(parsed.requirements);
    if (mergeTemporalRoles(previous?.temporalRoles, time.temporalRoles).length > 8)
      throw new AppError("PLANNING_ERROR", "Runtime supports at most eight active time roles.", 422,
        { decision: draft, initialPlanningTechnicalFailure: true });
  }
  let selection: RunInputDecision["selection"];
  if (inputs && inputs !== "keep") {
    const edits = intent.deliverables.filter(file => file.action === "modify" || file.action === "transform").map(file => file.targetId);
    const bound = bindHistory(input.workset, "new_goal", undefined, inputs, uploads, directories.map(d => d.id), [input.message.text], () => ({
      targets: edits, fileTargets: intent.deliverables.filter(file => file.surface === "workspace_artifact")
        .flatMap((file, fileIndex) => edits.includes(file.targetId) ? [{ targetId: file.targetId, fileIndex }] : []),
    }));
    if (bound.diagnostics.length || edits.length && !bound.originalAvailable)
      throw new AppError("PLANNING_ERROR", bound.diagnostics[0]?.expected ?? "Select a verifiable original.", 422,
        { planDiagnostics: bound.diagnostics });
    if (bound.workspaceIds.length) {
      if (!input.discovery) throw new AppError("FORBIDDEN", "Workspace selection is not authorized", 403);
      bound.inputs.push(...await input.discovery.bindFiles(bound.workspaceIds));
    }
    selection = { inputs: bound.inputs.map(item => {
      if (item.kind !== "upload" || item.scopes !== undefined) return item;
      const prior = previous?.inputs.find(old => old.kind === "upload" && old.id === item.id && old.sha256 === item.sha256);
      return prior?.kind === "upload" && prior.scopes ? { ...item, scopes: prior.scopes } : item;
    }) };
  }
  const sameGoal = previous && value.effectiveGoal.trim() === previous.effectiveGoal.trim();
  if (previous && !value.detachPriorGoal && !time
      && (value.requiredCapabilityReferences === undefined || isDeepStrictEqual(value.requiredCapabilityReferences, previous.requiredCapabilityReferences)) && sameGoal && isDeepStrictEqual(value.userConstraints, previous.userConstraints) && isDeepStrictEqual(intent, previous.taskIntent)
      && (!selection || isDeepStrictEqual(inputUseKeys(selection.inputs), inputUseKeys(previous.inputs))))
    throw new AppError("PLANNING_ERROR", "This amendment changes nothing. Update the affected decision.", 422);
  const delivery = selection && intent.deliverables.length === 1 && intent.deliverables[0].surface === "conversation"
    ? { ...intent, deliverables: [{ ...intent.deliverables[0], purpose: value.effectiveGoal }] } : intent;
  return { ...value, ...(value.requiredCapabilityReferences !== undefined && { requiredCapabilityReferences:
    value.requiredCapabilityReferences.map(({ kind, reference }) => ({ kind, reference })) }), selection, time, taskIntent: delivery };
}
