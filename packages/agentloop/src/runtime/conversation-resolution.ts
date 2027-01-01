import { MEMORY_READ_POLICY } from "./memory-read-state.ts";
import { currentUserClauses } from "./resolver-constraints.ts";
import { prepareResolver, resolverScope, type ResolverDecisions } from "./resolver-module.ts";
import { checkDecisionCancellation, requestDecision } from "./decision-request.ts";
import { resumeOpeningCorrection } from "./first-decision-checkpoint.ts";
import { firstDecisionOptions, firstMethodInput, stoppedFirstDecision, firstSemanticTool, bindFirstMemory, type FirstDecision } from "./first-decision.ts";
import { methodProgress } from "../planning/method-selection.ts";
import { resolverToolView, capabilityInventoryView } from "../tools/tool-catalog-view.ts";
import { renderSelection } from "./context-compression/index.ts";
import { assembleStageContext } from "./stage-context-assembly.ts";
import { renderPromptBlocks } from "./prompt-sections.ts";
import { bindNativeContextSources } from "./context-presentation.ts";
import type { ContextProjectionNeed } from "./context-projection.ts";
import { type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import { INTENT_INPUT_TOOL, requirePlanningInput } from "../planning/planning-input.ts";
import { INTERNAL_INFORMATION_POLICY } from "./internal-information-policy.ts";
import { observationHash } from "./observation-identity.ts";
import { resolverRepairMessages, RESOLVER_CORRECTION_TOOL, resolverCheckpointFromEvents, resolverCorrectionTool, applyResolverFieldEdits, type ResolverCheckpoint } from "./resolver-repair.ts";
import { randomUUID } from "node:crypto";
import { uploadContextInputs } from "./turn-uploads.ts";
import { isMethodDiagnostic, UNGROUNDED_METHOD } from "./method-references.ts";
import type { ConversationTurnResolution } from "../planning/contracts.ts";
import { conversationReconstructionContext } from "./conversation-intent-reconstruction.ts";
import { firstMethodCatalog } from "./work-policy.ts";
import { AppError } from "../shared/errors.ts";
import type { ModelInvocation, ModelMessage, ModelResponse, ModelToolDefinition, RuntimeEvent } from "./contracts.ts";
import { acceptedHumanLoopUserTexts, USER_AUTHORITY_INSTRUCTION, USER_DELIVERY_SCOPE_INSTRUCTION } from "./user-authority.ts";
import { isHistoryDiagnostic } from "./resolver-edits.ts";
import { priorGoalView, historyChoices, resolverInputs } from "./resolver-history.ts";
import { CONVERSATION_HISTORY_TOOL_NAME, HISTORY_SEARCH_TOOL_NAME, CONVERSATION_HISTORY_READ_LIMIT } from "./conversation-history-discovery.ts";
import { type StoredRunEvent } from "./runtime-event-query-service.ts";
import { CONVERSATION_TURN_TOOL_NAME, conversationTurnTool, CONVERSATION_TURN_RESOLUTION_ATTEMPTS, parseConversationTurnResolution, bindConversationChoice, conversationTurnPriorInput, type ConversationIntentExternalContext, resolverSourceCatalog } from "./resolver-binding.ts";
import { optionalRecord } from "./decision-values.ts";

export function submissionMessage(userText: string, currentUserAttachments?: readonly { id: string; name: string }[]): ModelMessage {
  return { role: "user", content: currentUserAttachments?.length ? JSON.stringify({ currentUserAttachments, userText }) : userText };
}

function bindingBlocker(diagnostics?: readonly PlanDiagnostic[]) {
  const gaps = diagnostics?.filter(d => !d.allowedPaths.length);
  if (!gaps?.length) return;
  const reason = gaps.some(d => d.stage === "admission") ? "capability_unavailable" : "runtime_capacity";
  return new AppError("PLANNING_ERROR", gaps.map(d => d.path + ": " + d.expected).join("\n"), 422,
    { reason, initialPlanningTechnicalFailure: true, planDiagnostics: diagnostics });
}

export async function decideConversationWork(
  decisions: ResolverDecisions,
  model: { completeWithRequestTelemetry(invocation: ModelInvocation, emit: (event: RuntimeEvent) => Promise<void>,
    base: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<ModelResponse> },
  emit: (event: RuntimeEvent) => Promise<void>,
  input: string,
  conversationHistory: readonly ModelMessage[] | undefined,
  context: ConversationIntentExternalContext,
  signal?: AbortSignal,
  priorEvents: readonly StoredRunEvent[] = [],
  checkAccess?: () => Promise<void>,
): Promise<{ resolution: ConversationTurnResolution; opening?: FirstDecision }> {
  // The event repository charges a request at dispatch. Only a recorded
  // discovery response can release its semantic attempt, never an interruption.
  const { resolver, resolverKnowledge } = decisions;
  const active = priorEvents.slice(priorEvents.findLastIndex(event =>
    event.type === "human_loop.answered" || event.type === "conversation.turn.resolved") + 1);
  const used = usedResolverAttempts(active);
  const maxHistoryReads = context.historyDiscovery ? CONVERSATION_HISTORY_READ_LIMIT : 0;
  const maxRequests = CONVERSATION_TURN_RESOLUTION_ATTEMPTS + maxHistoryReads;
  if (resolver.descriptor.kind === "model") await emit({ type: "conversation.turn.resolution_started", data: { maxAttempts: maxRequests,
    maxResolutionAttempts: CONVERSATION_TURN_RESOLUTION_ATTEMPTS, maxHistoryReads } });
  const runtimeContextId = `conversation-turn-context:${randomUUID()}`;
  // Authority, catalog, evidence and frozen clock all participate. Snapshot
  // capture time alone is bookkeeping, not a change to capability knowledge.
  const openingEligible = context.openingPolicy && !context.sources.length
    && !context.visibleDirectories.length && !context.humanLoopAnswers?.length
    && !context.conversationWorkingSet?.runCount && !context.historyDiscovery?.status().runCount && !conversationHistory?.length;
  const decisionPurpose = openingEligible ? "first_decision" : "conversation";
  const bindChoice = (candidate: Record<string, unknown>, editing: boolean) =>
    bindConversationChoice(openingEligible ? bindFirstMemory(candidate) : candidate, context, input, editing, decisionPurpose);
  const scope = resolverScope(resolver, decisionPurpose);
  const computeResolverBasis = () => {
    const { runId: _requestScope, historyDiscovery: _historyProvider, ...resolverFacts } = context;
    return observationHash({ scope, resolverKnowledge, input, conversationHistory, decisionSchema: conversationTurnTool(context, input).inputSchema, context: { ...resolverFacts,
      runtimeCapabilitySnapshots: context.runtimeCapabilitySnapshots?.map(({ capturedAt: _time, ...snapshot }) => snapshot),
    } });
  };
  let resolverBasis = computeResolverBasis();
  const openingCatalog = context.openingPolicy ? firstMethodCatalog(context.availableTools ?? [], context.availableSkills ?? []) : undefined;
  const savedOpening = openingCatalog ? resumeOpeningCorrection(active, resolverBasis, openingCatalog) : {};
  let methodCorrection = savedOpening.correction;
  let methodRequestId = savedOpening.requestId;
  let pendingMethods = savedOpening.pending;
  let draft: ResolverCheckpoint | undefined = resolverCheckpointFromEvents(active, resolverBasis);
  let candidateRevision = draft?.revision ?? 0;
  if (!draft && methodCorrection && savedOpening.stopped) {
    const stopped = { ...stoppedFirstDecision(input, methodCorrection, savedOpening.stopped), requestId: savedOpening.requestId };
    const parsed = bindChoice(stopped.resolutionInput, false);
    if (parsed.valid) return { resolution: parsed.resolution, opening: stopped };
    const blocked = bindingBlocker(parsed.fieldDiagnostics);
    if (blocked) throw blocked;
    if (!parsed.fieldDiagnostics?.length) throw new AppError("PLANNING_ERROR", parsed.feedback, 422, { initialPlanningTechnicalFailure: true });
    pendingMethods = { requestId: savedOpening.requestId, stoppedMethods: stopped.stoppedMethods };
    draft = { revision: ++candidateRevision, basis: resolverBasis, candidate: stopped.resolutionInput, diagnostics: parsed.fieldDiagnostics };
    methodCorrection = undefined;
  }
  if (draft !== undefined) {
    const parsed = bindChoice(optionalRecord(draft.candidate), true);
    const blocked = !parsed.valid && bindingBlocker(parsed.fieldDiagnostics);
    if (blocked) throw blocked;
    // Recompute diagnostics with the current parser; never trust saved paths.
    draft = !parsed.valid && parsed.fieldDiagnostics?.length
      ? { ...draft, diagnostics: parsed.fieldDiagnostics } : undefined;
  }
  let repairFeedback: string | undefined;
  const repairMessages: ModelMessage[] = [];
  const retainRepairFeedback = (feedback: string, response: ModelResponse) => {
    repairFeedback = feedback;
    // Keep the rejected arguments next to their actual validation result.
    // A detached error alone makes the model regenerate (and regress) fields
    // it cannot see. No service operation is invoked by this resolver tool.
    if (draft === undefined) repairMessages.push(...resolverRepairMessages(response, repairFeedback));
  };
  let reconstructing = false;
  let lastFailureWasBinding = false;
  let historyReads = active.filter(event => event.type === "conversation.history.read").length;
  const beginReconstruction = async (attempt: number) => {
    if (reconstructing || attempt === CONVERSATION_TURN_RESOLUTION_ATTEMPTS) return;
    reconstructing = true;
    // Re-derive intent from durable evidence rather than anchoring the model
    // to a malformed proposal. Further reconstruction repairs retain context.
    const historicalReads = repairMessages.filter(message => message.role === "tool"
      ? [CONVERSATION_HISTORY_TOOL_NAME, HISTORY_SEARCH_TOOL_NAME].includes(message.name ?? "")
      : message.role === "assistant" && message.toolCalls?.length && message.toolCalls.every(call => [CONVERSATION_HISTORY_TOOL_NAME, HISTORY_SEARCH_TOOL_NAME].includes(call.name)));
    repairMessages.splice(0, repairMessages.length, ...historicalReads);
    await emit({ type: "conversation.turn.reconstruction_started", data: { resolverAttempt: attempt,
      reason: "prior_work_binding", priorRunCount: context.conversationWorkingSet?.runCount ?? 0 } });
  };
  const rejectedCandidates = new Set<string>();
  const priorFailures = active.filter(event => event.type === "conversation.turn.resolution_rejected"
    && event.data.resolverBasis === resolverBasis);
  for (const { data } of priorFailures) {
    if (data.reason === "no_progress" && (draft || !savedOpening.stopped))
      throw new AppError("PLANNING_ERROR", "Resolver already stopped on an unchanged decision", 422,
        { initialPlanningTechnicalFailure: true, reason: "no_progress" });
    if (typeof data.failureKey === "string") rejectedCandidates.add(data.failureKey);
  }
  const rejection = (candidate: unknown, feedback: string) => {
    const failureKey = observationHash({ basis: resolverBasis, candidate, feedback });
    const stalled = rejectedCandidates.has(failureKey);
    rejectedCandidates.add(failureKey);
    return { failureKey, resolverBasis, ...(stalled && { reason: "no_progress" }) };
  };
  const savedMethods = () => methodCorrection ? { requestId: methodRequestId, privatePlanDraft: { correction: methodCorrection } }
    : pendingMethods ? { privatePlanDraft: { pending: pendingMethods } } : {};
  const checkReadBasis = async () => {
    await checkAccess?.();
    try {
      await context.historyDiscovery?.revalidateReads();
      checkDecisionCancellation(signal);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "PLANNING_ERROR") throw error;
      // Permission to retry cannot restore an invalid source version.
      throw new AppError(error.code, error.message, error.status, { ...error.details, initialPlanningTechnicalFailure: true });
    }
  };
  const stalledReads = new Set(active.flatMap(event => event.type === "conversation.history.read"
    && typeof event.data.stalledKey === "string" ? [event.data.stalledKey] : []));
  let resolutionAttempts = used;
  for (let attempt = used + 1; attempt <= CONVERSATION_TURN_RESOLUTION_ATTEMPTS; attempt += 1) {
    resolutionAttempts = attempt;
    await checkReadBasis();
    const resolverTool = openingEligible ? firstSemanticTool(conversationTurnTool(context, input)) : conversationTurnTool(context, input);
    const selectedTool = draft === undefined ? resolverTool : resolverCorrectionTool(draft, resolverTool.inputSchema);
    const openingOptions = openingEligible && !draft && !reconstructing && !historyReads
      ? firstDecisionOptions(openingCatalog!,
          resolverTool, methodCorrection, context.openingPolicy, input) : undefined;
    // Discovery can only address an unresolved identity. A correction to a
    // grounded operation, method or delivery cannot spend history reads.
    const canDiscover = !methodCorrection && (!draft || draft.diagnostics.some(d =>
      d.code === "DISPUTED_GOAL" || isHistoryDiagnostic(d) && d.code !== "UNAVAILABLE_GOAL_SELECTOR"));
    const inputDetailOnly = draft?.diagnostics.every(d => d.pointer.startsWith("/inputs/") && d.code !== "DISPUTED_INPUT_ROLE") === true;
    const historyReviewOnly = draft?.diagnostics.every(d => d.code === "DISPUTED_INPUT_ROLE" || d.code === "INPUT_COMBINATION"
      || isHistoryDiagnostic(d) && d.code !== "UNAVAILABLE_GOAL_SELECTOR") === true;
    let resolverInputs: ReturnType<typeof assembleStageContext>;
    const files = uploadContextInputs(resolverSourceCatalog(context));
    const currentUserAttachments = files.find(item => item.role === "input")?.value;
    const methodReview = draft?.diagnostics.some(isMethodDiagnostic) === true;
    const scopeOnly = inputDetailOnly && draft?.diagnostics.every(d => d.pointer.includes("/scopes/"));
    const decisionContext = scopeOnly ? {
      ...context, conversationWorkingSet: undefined, historyDiscovery: undefined, priorPreferences: undefined, priorFacts: undefined,
      visibleDirectories: [], sources: context.sources.filter(source =>
        (draft?.candidate as { inputs: { id: string }[] }).inputs.some(choice => choice.id === source.id)),
    } : context;
    const resolverContext = formatConversationTurnContext(decisionContext, input, files, reconstructing && !inputDetailOnly,
      { runId: context.runId, phase: "intent", resolverBasis, runtimeContextId }, assembled => { resolverInputs = assembled; },
      methodReview || inputDetailOnly || historyReviewOnly || draft?.diagnostics.some(d => d.code === "INVALID_OUTPUT_SOURCE") === true, openingOptions, resolverKnowledge);
    const purpose = openingOptions ? "first_decision" : "conversation";
    const correction = draft ? {
      candidate: methodReview ? methodReviewCandidate(draft.candidate, draft.diagnostics) : draft.candidate,
      diagnostics: draft.diagnostics,
    } : methodCorrection ? {
      candidate: { ...methodCorrection.resolutionInput, ...methodCorrection.candidate },
      diagnostics: methodCorrection.diagnostics,
    } : undefined;
    const prepared = prepareResolver(resolver, {
      purpose, userText: input, facts: resolverInputs!.view,
      attachments: currentUserAttachments, hasHistory: Boolean(context.conversationWorkingSet?.runCount || conversationHistory?.length),
      history: inputDetailOnly ? undefined : conversationHistory?.flatMap(m => m.role === "user" || m.role === "assistant" ? [{ role: m.role, content: m.content }] : []),
      historyReviewOnly, reconstructing,
    }, correction ?? (repairFeedback ? { feedback: repairFeedback } : undefined));
    const ask = (args: unknown): never => {
      const choices = historyChoices(context.conversationWorkingSet);
      return requirePlanningInput(args, "intent", undefined, {
        userInput: input, hasCandidates: Boolean(context.sources.length || choices.files.size || choices.workspace.size
          || context.historyDiscovery?.status().nextRunsRead || context.historyDiscovery?.status().incompleteArtifactGoals.length),
      });
    };
    const bound = async (resolution: ConversationTurnResolution, ids?: readonly import("./resolver-control.ts").ResolverInputChoice[]): Promise<ConversationTurnResolution> => {
      if (!ids?.length) return resolution;
      const discovery = context.historyDiscovery;
      if (!discovery) throw new AppError("FORBIDDEN", "Workspace selection is not authorized", 403);
      const pinned = await discovery.bindFiles(ids);
      return { ...resolution, inputs: [...resolution.inputs, ...pinned] };
    };
    if (prepared.kind === "proposal") {
      checkDecisionCancellation(signal);
      if (prepared.proposal.control === "clarify_goal") return ask(prepared.proposal.arguments);
      const candidate = optionalRecord(prepared.proposal.arguments);
      const parsed = bindConversationChoice(candidate, context, input, false);
      if (!parsed.valid) throw bindingBlocker(parsed.fieldDiagnostics) ?? new AppError("PLANNING_ERROR", parsed.feedback, 422,
        { initialPlanningTechnicalFailure: true, planDiagnostics: parsed.fieldDiagnostics });
      return { resolution: await bound({ ...parsed.resolution, source: "deterministic" }, parsed.workspaceIds) };
    }
    const system = renderPromptBlocks([
      { key: "resolver.rules", stability: "stable", content: [INTERNAL_INFORMATION_POLICY, USER_AUTHORITY_INSTRUCTION,
        USER_DELIVERY_SCOPE_INSTRUCTION, MEMORY_READ_POLICY, prepared.prompt.instructions].join("\n") },
      ...(repairFeedback === undefined ? [] : [{ key: "resolver.feedback", content: 'The previous turn-resolution response was invalid.\n' + repairFeedback }]),
    ]);
    const runtime = renderPromptBlocks([
      { key: "runtime.base", content: resolverContext.content, sections: resolverContext.promptSections.sections },
      ...(correction ? [{ key: "resolver.correction", content: JSON.stringify({
        ...(draft && { schema: "agentloop.resolverDraft/v1" }), ...correction,
      }) }] : []),
    ]);
    // The text and files were submitted together. Keep them in the same
    // native message, separate from historical candidates and system rules.
    const currentUserMessage = submissionMessage(input, currentUserAttachments);
    bindNativeContextSources(currentUserMessage, resolverInputs!.nativeSources);
    const requestId = "conversation-turn:" + randomUUID();
    const response = await requestDecision(signal, emit, { type: "conversation.turn.attempt_started",
      data: { attempt, maxAttempts: maxRequests, requestId, runtimeContextId, privateDecisionScope: resolverScope(resolver, purpose) } }, () => model.completeWithRequestTelemetry({
      runId: requestId,
      systemPrompt: system.content,
      systemPromptSections: system.promptSections,
      phase: "planning",
      runtimeContext: {
        id: runtimeContextId,
        phase: "planning",
        content: runtime.content,
        promptSections: runtime.promptSections,
      },
      messages: [
        ...(inputDetailOnly ? [] : conversationHistory ?? []),
        currentUserMessage,
        ...(inputDetailOnly ? [] : repairMessages),
      ],
      tools: [...(openingOptions?.controls ?? [selectedTool, INTENT_INPUT_TOOL]), ...(canDiscover && historyReads < maxHistoryReads ? [context.historyDiscovery?.tool(), context.historyDiscovery?.searchTool()] : [])
        .filter((tool): tool is ModelToolDefinition => tool !== undefined)],
      toolChoice: "required",
    }, emit, {
      phase: "planning",
      purpose: reconstructing ? "conversation_history_reconstruction" : openingOptions ? "first_decision" : "conversation_turn_resolver",
      resolverAttempt: attempt,
    }, signal));
    // A grant or a source can change while the provider is working. A stale
    // response cannot trigger a new read, a user question or a binding.
    await checkReadBasis();
    if (response.finishReason === "error") throw new AppError("MODEL_ERROR", "Resolver response failed before submission", 502);
    if (response.finishReason !== "length" && response.toolCalls.length > 0
      && response.toolCalls.every(call => [CONVERSATION_HISTORY_TOOL_NAME, HISTORY_SEARCH_TOOL_NAME].includes(call.name)) && context.historyDiscovery && canDiscover) {
      if (historyReads + response.toolCalls.length > maxHistoryReads) throw new AppError("PLANNING_ERROR", "Historical source discovery reached its read budget; history coverage remains incomplete", 422,
        { reason: "history_discovery_budget_exhausted", historyReads, requestedReads: response.toolCalls.length, maxHistoryReads, initialPlanningTechnicalFailure: true });
      const toolMessages: ModelMessage[] = [];
      const nativeCalls: ModelResponse["toolCalls"][number][] = [];
      const seen = new Set<string>();
      let advanced = false, repeated = false;
      for (const [index, call] of response.toolCalls.entries()) {
        await checkReadBasis();
        const raw = optionalRecord(call.arguments);
        const key = observationHash([call.name, Object.entries(raw.view === "workspace"
          ? { ...raw, directory: raw.directory === "." ? "" : raw.directory ?? "" } : raw).sort(([a],[b]) => a.localeCompare(b))]);
        historyReads += 1;
        let payload: Record<string, unknown>, sources: readonly ContextProjectionNeed[] = [], isError = false;
        try {
          const discovery = context.historyDiscovery!;
          const read = seen.has(key) ? { data: { view: raw.view, alreadyCovered: true }, sources: [] } : call.name === HISTORY_SEARCH_TOOL_NAME ? await discovery.search(call.arguments) : await discovery.read(call.arguments); payload = read.data; sources = read.sources;
          seen.add(key);
          context = { ...context, conversationWorkingSet: context.historyDiscovery!.workset };
          resolverBasis = computeResolverBasis();
          if (draft) draft = { ...draft, basis: resolverBasis };
        } catch (error) {
          if (!(error instanceof AppError) || error.code === "FORBIDDEN" || error.code === "CANCELLED" || error.status === 409) throw error;
          isError = true; payload = { schema: "agentloop.conversationHistoryRead/v1", error: { code: error.code, message: error.message } };
        }
        const progress = !isError && !payload.alreadyCovered;
        const stalledKey = progress ? undefined : observationHash([resolverBasis, key]);
        if (stalledKey) {
          repeated ||= stalledReads.has(stalledKey);
          stalledReads.add(stalledKey);
        }
        advanced ||= progress;
        const toolMessage: ModelMessage = { role: "tool", toolCallId: call.id, name: call.name, content: JSON.stringify(payload), isError };
        if (sources.length) bindNativeContextSources(toolMessage, sources);
        if (!call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) {
          repairMessages.push(...resolverRepairMessages({ ...response, toolCalls: [call] }, JSON.stringify(payload)));
        } else {
          nativeCalls.push(call); toolMessages.push(toolMessage);
        }
        await emit({ type: "conversation.history.read", data: { requestId, toolCallId: call.id, status: isError ? "failed" : "succeeded",
          view: call.name === HISTORY_SEARCH_TOOL_NAME ? "search" : ["runs", "results", "result", "file", "workspace", "artifacts"].includes(String(payload.view)) ? payload.view : "invalid",
          progress: progress ? "advanced" : isError ? "invalid" : "covered",
          ...(stalledKey && { stalledKey }), ...(index === response.toolCalls.length - 1 && { batchAdvanced: advanced }),
          ...(payload.view === "workspace" && { page: { version: payload.version, offset: payload.offset,
            unit: "entries", added: payload.added, total: payload.total, complete: payload.complete } }),
          readNumber: historyReads, sourceWindows: sources.map(source => ({ sourceId: source.sourceId, version: source.version, scope: source.scope, selection: source.selection })),
          coverage: context.historyDiscovery!.status(), ...(call.name === HISTORY_SEARCH_TOOL_NAME ? { searchCoverage: payload.coverage, matchCount: Array.isArray(payload.matches) ? payload.matches.length : 0 } : {}) } });
      }
      if (nativeCalls.length) repairMessages.push({ role: "assistant", content: response.content, toolCalls: nativeCalls,
        ...(response.reasoningContent === undefined ? {} : { reasoningContent: response.reasoningContent }) }, ...toolMessages);
      // Release one attempt only after a completed batch adds a fact or exact range.
      if (advanced) attempt -= 1;
      else if (repeated || attempt === CONVERSATION_TURN_RESOLUTION_ATTEMPTS)
        throw new AppError("PLANNING_ERROR", "Source selection unresolved. No additional evidence was obtained. Discovery stopped before execution.", 422,
          { reason: "history_discovery_no_progress", historyReads, initialPlanningTechnicalFailure: true });
      continue;
    }
    if (!openingOptions && response.finishReason !== "length" && response.toolCalls.length === 1 && response.toolCalls[0]?.name === INTENT_INPUT_TOOL.name) {
      try {
        ask(response.toolCalls[0].arguments);
      }
      catch (error) {
        if (error instanceof AppError && error.code === "HUMAN_LOOP_REQUIRED") throw error;
        const feedback = error instanceof AppError && error.details?.materialRequestRejected ? error.message
          : `The user-input control was malformed: ${error instanceof Error ? error.message : "Invalid request"}. Submit the structured user question using the offered schema; do not ask the user to correct protocol fields.`;
        retainRepairFeedback(feedback, response);
        const failure = rejection(response.toolCalls[0].arguments, feedback);
        await emit({ type: "conversation.turn.resolution_rejected", data: { resolverAttempt: attempt, category: "user_input_shape", feedback, ...failure } });
        if (failure.reason) break;
        continue;
      }
    }
    let effectiveResponse = response;
    if (draft !== undefined) {
      try {
        if (response.finishReason === "length" || response.toolCalls.length !== 1 || response.toolCalls[0].name !== RESOLVER_CORRECTION_TOOL.name) throw new Error("Submit one complete correction for the current candidate.");
        const correction = response.toolCalls[0].arguments;
        const candidate = applyResolverFieldEdits(draft, correction);
        effectiveResponse = { ...response, toolCalls: [{ ...response.toolCalls[0], name: resolverTool.name, arguments: candidate }] };
      } catch (error) {
        retainRepairFeedback(error instanceof Error ? error.message : "Invalid resolver field correction", response);
        const failure = rejection({ candidate: draft.candidate, edit: response.toolCalls.map(call => call.arguments) }, repairFeedback!);
        if (response.toolCalls.length === 1 && observationHash(response.toolCalls[0].arguments) === observationHash(draft.candidate))
          failure.reason = "no_progress";
        await emit({ type: "conversation.turn.resolution_rejected", data: { resolverAttempt: attempt,
          category: "field_correction", feedback: repairFeedback, privateResolverDraft: draft.candidate,
          candidateRevision: draft.revision, fieldDiagnostics: draft.diagnostics, ...failure,
          ...savedMethods() } });
        if (failure.reason) break;
        continue;
      }
    }
    let selected = openingOptions?.read(response, input, { id: runtimeContextId, phase: "planning",
      content: runtime.content, promptSections: runtime.promptSections });
    // With simultaneous conflicts resolve the output first. No method
    // selection can repair an invalid semantic decision.
    let semanticFailure: ReturnType<typeof bindConversationChoice> | undefined;
    if (selected && "feedback" in selected && selected.repair && !methodCorrection) {
      const resolutionInput = firstMethodInput(input, selected.repair);
      const checked = bindChoice(resolutionInput, false);
      if (!checked.valid && checked.fieldDiagnostics?.length) {
        semanticFailure = checked;
        methodCorrection = selected.repair;
        methodRequestId = requestId;
        selected = { resolutionInput };
      }
    }
    if (selected && "feedback" in selected) {
      const failure = rejection(response.toolCalls.map(call => call.arguments), selected.feedback);
      const stalled = failure.reason || methodCorrection && (!selected.repair || !methodProgress(methodCorrection, selected.repair));
      const stop = stalled ? "no_progress" : attempt === CONVERSATION_TURN_RESOLUTION_ATTEMPTS ? "correction_budget" : undefined;
      await emit({ type: "conversation.turn.resolution_rejected", data: { resolverAttempt: attempt,
        category: "first_decision", feedback: selected.feedback, ...failure, requestId,
        ...((selected.repair ?? methodCorrection) && { privatePlanDraft: { correction: selected.repair ?? methodCorrection } }),
        ...(selected.repair && { fieldDiagnostics: selected.repair.diagnostics }),
        ...(stop && { reason: stop }) } });
      const lastMethods = selected.repair ?? methodCorrection;
      if (stop && lastMethods) {
        // Only the method choice stopped. Its semantic decision must still
        // pass the same Resolver as every other opening.
        selected = stoppedFirstDecision(input, lastMethods, stop);
      } else {
        if (selected.repair) methodCorrection = selected.repair;
        else {
          retainRepairFeedback(selected.feedback, response);
          if (stop) break;
        }
        continue;
      }
    }
    if (selected && !semanticFailure) methodCorrection = undefined;
    const opening = selected && { ...selected, requestId };
    if (opening) pendingMethods = opening.methods || opening.stoppedMethods
      ? { requestId, methods: opening.methods, stoppedMethods: opening.stoppedMethods } : undefined;
    const parsed = opening ? semanticFailure ?? bindChoice(opening.resolutionInput, false)
      : openingEligible && draft ? bindChoice(optionalRecord(effectiveResponse.toolCalls[0]?.arguments), true)
        : parseConversationTurnResolution(effectiveResponse, context, input,
          draft !== undefined && Array.isArray(optionalRecord(response.toolCalls[0]?.arguments).edits));
    draft = !parsed.valid && parsed.fieldDiagnostics?.length ? { revision: ++candidateRevision, basis: resolverBasis,
      candidate: parsed.reviewCandidate ?? opening?.resolutionInput ?? effectiveResponse.toolCalls[0].arguments, diagnostics: parsed.fieldDiagnostics } : undefined;
    lastFailureWasBinding = !parsed.valid && parsed.bindingFailure === true;
    if (parsed.valid) {
      if (methodCorrection && !opening) {
        // The method control owns only the unresolved arrays. Its original
        // request remains the source of the pending selection across reopen.
        const corrected = optionalRecord(effectiveResponse.toolCalls[0]?.arguments);
        methodCorrection = { ...methodCorrection, resolutionInput: corrected };
        const exhausted = attempt === CONVERSATION_TURN_RESOLUTION_ATTEMPTS;
        await emit({ type: "conversation.turn.resolution_rejected", data: { category: "first_decision",
          resolverAttempt: attempt, resolverBasis, ...savedMethods(), fieldDiagnostics: methodCorrection.diagnostics,
          feedback: methodCorrection.diagnostics.map(issue => issue.expected).join("\n"),
          ...(exhausted && { reason: "correction_budget" }) } });
        if (!exhausted) continue;
        return { resolution: parsed.resolution, opening: { requestId: methodRequestId,
          ...stoppedFirstDecision(input, methodCorrection, "correction_budget") } };
      }
      const finalResolution = await bound(parsed.resolution, parsed.workspaceIds);
      if (reconstructing) await emit({ type: "conversation.turn.reconstruction_completed", data: {
        resolverAttempt: attempt, mode: finalResolution.mode, relation: finalResolution.relation,
        ...(finalResolution.targetRunId === undefined ? {} : { targetRunId: finalResolution.targetRunId }),
      } });
      return { resolution: finalResolution, opening: opening ?? (pendingMethods
        ? { ...pendingMethods, resolutionInput: optionalRecord(effectiveResponse.toolCalls[0]?.arguments) } : undefined) };
    }
    // Structured field diagnostics already carry the initial rejection.
    // A malformed edit has its own feedback on the subsequent request.
    if (draft === undefined) {
      pendingMethods = undefined;
      methodCorrection = undefined;
      retainRepairFeedback(parsed.feedback, effectiveResponse);
    } else repairFeedback = undefined;
    // Compare the bound draft shape on both first decision and local edits.
    // The first control omits derived fields that are present after a merge.
    const blocked = bindingBlocker(parsed.fieldDiagnostics);
    const failure = rejection(draft ? draft.diagnostics.map(d => [d.code, d.pointer.replace(/\/\d+(?=\/|$)/g, "/*"), d.expected]).sort()
      : effectiveResponse.toolCalls.map(call => call.name), draft ? "decision_conflict" : parsed.feedback);
    await emit({
      type: "conversation.turn.resolution_rejected",
      data: {
        resolverAttempt: attempt, ...failure,
        category: blocked?.details?.reason ?? (draft?.diagnostics.some(d => d.code === "DECISION_CONFLICT") ? "decision_conflict" : "shape_contract"),
        ...(blocked && { reason: blocked.details?.reason }),
        ...(draft === undefined ? {} : { privateResolverDraft: draft.candidate, candidateRevision: draft.revision,
          fieldDiagnostics: draft.diagnostics, ...savedMethods() }),
        ...(parsed.bindingFailure ? { boundary: "prior_work_binding" } : {}),
        feedback: parsed.feedback,
        ...conversationTurnResolutionAttemptSummary(effectiveResponse, parsed.fieldDiagnostics),
      },
    });
    if (blocked) throw blocked;
    if (failure.reason) break;
    if (lastFailureWasBinding && !draft) await beginReconstruction(attempt);
  }
  if (lastFailureWasBinding) {
    const coverage = context.historyDiscovery?.status();
    throw new AppError("PLANNING_ERROR", "Historical source binding remains unresolved; invalid internal selectors or incomplete catalogs are not a user prerequisite", 422,
      { reason: coverage?.nextRunsRead ? "history_discovery_incomplete" : "history_source_binding_unresolved", coverage,
        unresolvedFields: draft?.diagnostics.map(d => d.pointer), initialPlanningTechnicalFailure: true });
  }
  throw new AppError(
    "PLANNING_ERROR",
    `Conversation turn resolver failed its canonical contract after ${resolutionAttempts} attempts`,
    422,
    { repairFeedback: repairFeedback ?? draft?.diagnostics.map(d => d.path + ": " + d.expected).join("\n"),
      planDiagnostics: draft?.diagnostics, initialPlanningTechnicalFailure: true },
  );
}


function methodReviewCandidate(candidate: unknown, diagnostics: readonly PlanDiagnostic[]) {
  const { requiredCapabilityReferences, taskIntent, targetGoalCandidateId, effectiveGoal, ...rest } = optionalRecord(candidate);
  if (!diagnostics.every(isMethodDiagnostic)) return { ...rest, targetGoalCandidateId, taskIntent, effectiveGoal,
    requiredCapabilityReferences: Array.isArray(requiredCapabilityReferences)
      ? requiredCapabilityReferences.map((entry, i) => diagnostics.some(d => isMethodDiagnostic(d)
        && d.pointer === "/requiredCapabilityReferences/" + i) ? { reference: optionalRecord(entry).reference } : entry)
      : requiredCapabilityReferences };
  const { fileRequests } = optionalRecord(taskIntent);
  return {
    targetGoalCandidateId,
    requiredCapabilityReferences: Array.isArray(requiredCapabilityReferences)
      ? requiredCapabilityReferences.map(entry => ({ reference: optionalRecord(entry).reference })) : [],
    taskIntent: { fileRequests: Array.isArray(fileRequests) ? fileRequests.map(item => {
      const { format, recommendedFormat } = optionalRecord(item);
      return { format, recommendedFormat };
    }) : [] },
  };
}

function conversationTurnResolutionAttemptSummary(response: ModelResponse, diagnostics?: readonly PlanDiagnostic[]): Readonly<Record<string, unknown>> {
  const call = response.toolCalls.find((item) => item.name === CONVERSATION_TURN_TOOL_NAME);
  const value = optionalRecord(call?.arguments);
  const intent = optionalRecord(value.taskIntent);
  const deliverables = Array.isArray(intent.fileRequests) ? intent.fileRequests : [];
  const references = value.requiredCapabilityReferences;
  return {
    toolCallCount: response.toolCalls.length,
    toolCallNames: response.toolCalls.map((item) => item.name),
    ...(typeof value.mode === "string" ? { mode: value.mode } : {}),
    ...(typeof value.relation === "string" ? { relation: value.relation } : {}),
    ...(Array.isArray(value.inputs) ? { selectedInputCount: value.inputs.length } : {}),
    ...(typeof value.memoryAction === "string" ? { memoryAction: value.memoryAction } : {}),
    ...(Array.isArray(value.memoryIntents) ? { memoryIntentCount: value.memoryIntents.length } : {}),
    capabilityReferenceShape: references === undefined ? "missing" : Array.isArray(references) ? "array" : "invalid_type",
    ...(Array.isArray(references) ? {
      capabilityReferenceCount: references.length,
      ...(diagnostics && { capabilityReferenceUngroundedCount: diagnostics.filter(d => d.code === UNGROUNDED_METHOD).length }),
    } : {}),
    timeRequirementCount: Array.isArray(value.timeRequirements) ? value.timeRequirements.length : 0,
    timeRequirementKinds: Array.isArray(value.timeRequirements) ? value.timeRequirements.map(item => {
      const kind = optionalRecord(item).kind; return ["interval", "recurring", "business_calendar"].includes(String(kind)) ? kind : "invalid";
    }).slice(0, 8) : [],
    ...(typeof value.targetGoalCandidateId === "string" ? { targetGoalCandidateId: value.targetGoalCandidateId } : {}),
    deliverableKinds: deliverables.map((item) => optionalRecord(item).kind).filter((item) => typeof item === "string"),
    deliverableExpectedArtifactCounts: deliverables.map((item) => {
      const count = optionalRecord(item).expectedArtifactCount;
      return Number.isInteger(count) ? count : null;
    }),
  };
}

function formatConversationTurnContext(context: ConversationIntentExternalContext, input: string,
  files: ReturnType<typeof uploadContextInputs>, reconstructing = false,
  scope: unknown, collectInput: (input: ReturnType<typeof assembleStageContext>) => void, omitCapabilities: boolean, opening?: ReturnType<typeof firstDecisionOptions>,
  resolverKnowledge?: ResolverDecisions["resolverKnowledge"]) {
  const workset = context.conversationWorkingSet;
  const { goals } = historyChoices(workset);
  const goalCandidateIdByRunId = new Map([...goals].map(([id, run]) => [run, id]));
  const uploads = resolverSourceCatalog(context);
  const inputCandidates = resolverInputs(workset, uploads, context.visibleDirectories);
  const userTexts = [input, ...acceptedHumanLoopUserTexts(context.humanLoopAnswers ?? [])];
  const priorGoalCandidates = priorGoalView(workset, uploads, context.submissionRunIds, context.visibleDirectories, true);
  const stageInput: Parameters<typeof assembleStageContext>[0] = { scope, required: [
    { key: "userText", sourceId: "resolver:current-user-input", role: "input", carrier: "native", value: input },
    { key: "priorGoalCandidates", sourceId: "resolver:priorGoalCandidates", role: "input", value: priorGoalCandidates },
    { key: "currentUserClauses", sourceId: "resolver:currentUserClauses", role: "constraints",
      value: currentUserClauses(userTexts) },

    { key: "inputCandidates", sourceId: "resolver:inputCandidates", role: "candidate", value: inputCandidates },
    ...files.filter(item => item.role === "input").map(item => ({ ...item, carrier: "native" as const })) ,
    { key: "humanLoopAnswers", sourceId: "resolver:accepted-input", role: "constraints", value: context.humanLoopAnswers?.length ? context.humanLoopAnswers : undefined, optional: true },
    // A local decision about a user instruction needs no catalog. In particular,
    // a namesake in a different category must not bias the correction.
    ...(omitCapabilities ? [] : [
      { key: "availableSkills", sourceId: "resolver:availableSkills", role: "capabilities" as const,
        // A pure intent decision needs applicability, not candidate identifiers.
        // Opening method selection and the later answer inventory own their full catalog.
        value: (context.availableSkills ?? []).map(({ id, name, description }) => ({
          ...(opening ? { id, name } : userTexts.some(text => text.includes(name)) ? { name } : {}), description,
        })) },
      { key: "availableTools", sourceId: "resolver:availableTools", role: "capabilities" as const,
        value: (context.availableTools ?? []).map(tool => ({ ...resolverToolView(tool, userTexts),
          ...(opening ? { methods: tool.capabilities?.filter(c => opening.capabilityIds.has(c.id)).map(c => ({ id: c.id, description: c.description })) } : {}) })) },
      ...(opening?.skillOperations.length ? [{ key: "availableSkillOperations", sourceId: "resolver:skillOperations",
        role: "capabilities" as const, value: opening.skillOperations }] : []),
      { key: "runtimeCapabilityInventories", sourceId: "resolver:runtimeCapabilityInventories", role: "capabilities" as const, value: (context.runtimeCapabilitySnapshots ?? []).map(capabilityInventoryView) },
    ]),
  ], advisoryKeys: ["priorPreferences", "priorFacts", "resolverKnowledge"], historicalKeys: ["conversationWorkingSet", "historyReconstruction"], supporting: {
    schema: "agentloop.conversationTurnContext/v1",
    ...(resolverKnowledge && { resolverKnowledge }),
    ...(reconstructing ? { historyReconstruction: conversationReconstructionContext(workset, goalCandidateIdByRunId) } : {}),
    ...(context.priorPreferences === undefined ? {} : { priorPreferences: context.priorPreferences }),
    ...(context.priorFacts === undefined ? {} : { priorFacts: context.priorFacts }),
    ...(context.memoryReadState === undefined ? {} : { memoryReadState: context.memoryReadState }),
    ...(context.runtimeClock === undefined ? {} : { runtimeClock: context.runtimeClock }),
    externalContextPolicy: {
      purpose: opening ? "first_decision" : "intent_classification_only",
      contentAccess: "metadata_only",
      ...(opening ? { responseContract: {
        instruction: "Submit exactly one next-step decision by calling a provided control tool with its schema-valid arguments. Standalone text is not a submitted decision.",
        controls: opening.controls.map(tool => tool.name),
      } } : { replyBoundary: "Bind previous answers as Results when the reply needs their content. Historical user wording remains available for reference. Mode selects task orchestration and delivery, not Tool authority. State-changing work, command/Skill workflows and artifact production should be planned as execute." }),
      sideEffectBoundary: "This resolution expresses semantic need only and cannot authorize destructive or external side effects.",
      capabilityBoundary: "Capability inventories describe only their explicit scope and source state. They are metadata, not user intent, source content, or execution permission. Execution schemas are selected from current work and independent authorization.",
    },
    ...(context.historyDiscovery === undefined ? {} : { historyDiscovery: context.historyDiscovery.status() }),
    conversationWorkingSet: {
      ...(workset?.activeGoal === undefined ? {} : {
        activeGoalCandidateId: goalCandidateIdByRunId.get(workset.activeGoal.runId),
      }),
      failedBoundaryCount: workset?.failedBoundaries.length ?? 0,
      ...(workset === undefined ? {} : { recommendedCapabilities: workset.recommendedCapabilities }),
    },
  } };
  const assembled = assembleStageContext(stageInput);
  collectInput(assembled);
  const render = (tag: string, view: Readonly<Record<string, unknown>>, primaryKeys: readonly string[]) =>
    renderSelection(view,primaryKeys,[],json => [`<${tag} source="server">`,json,`</${tag}>`].join("\n"));
  const full = render("conversation_turn_context", assembled.view, assembled.primaryKeys);
  // These are the phase owner's selected descriptions, not a frozen catalog or
  // an execution grant. Live inventories, user clauses and corrections remain
  // dynamic. User-dependent names and revocation may rebuild this prefix.
  const catalogKeys = new Set(["availableSkills", "availableTools", "availableSkillOperations"]);
  const catalogInputs = stageInput.required.filter(item => catalogKeys.has(item.key));
  if (!catalogInputs.length) return renderPromptBlocks([
    { key: "runtime.base", ...full, contextNeeds: assembled.needs, contextSources: assembled.sources },
  ]);
  const catalogSourceIds = new Set(catalogInputs.map(item => item.sourceId));
  const select = (catalog: boolean) => Object.fromEntries(Object.entries(assembled.view)
    .filter(([key]) => catalogKeys.has(key) === catalog));
  // Partition before encoding: local JSON pointers cannot cross the two roots.
  const split = renderPromptBlocks([
    { key: "resolver.capability-catalog", stability: "stable",
      ...render("resolver_capability_catalog", select(true), assembled.primaryKeys.filter(key => catalogKeys.has(key))),
      contextSources: assembled.sources.filter(source => catalogSourceIds.has(source.sourceId)) },
    { key: "runtime.base",
      ...render("conversation_turn_context", select(false), assembled.primaryKeys.filter(key => !catalogKeys.has(key))),
      contextSources: assembled.sources.filter(source => !catalogSourceIds.has(source.sourceId)),
      // Requirements and measurements describe the full phase selection,
      // independently of which section carries each exact value.
      contextNeeds: assembled.needs },
  ]);
  // Keep the complete legacy representation from the same typed selection.
  // Do not claim the old aggregate string digest as a split source witness;
  // exact per-input sources above cover both lossless representations.
  return renderPromptBlocks([{ key: "runtime.base", ...full, directContent:full.directContent ?? full.content, sections: split.promptSections.sections }]);
}

export function usedResolverAttempts(events: readonly Pick<StoredRunEvent, "type" | "data">[]) {
  const released = new Set(events.filter(e => e.type === "conversation.history.read" && e.data.batchAdvanced === true
    && typeof e.data.requestId === "string").map(e => e.data.requestId));
  return events.filter(e => e.type === "conversation.turn.attempt_started" && !released.has(e.data.requestId)).length;
}
