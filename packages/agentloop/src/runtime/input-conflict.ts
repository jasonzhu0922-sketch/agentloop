import { z } from "zod";
import { MODEL_TEMPORAL_SCOPE_SCHEMA } from "./runtime-clock.ts";
import { uploadCoverageDefinitions } from "./upload-schema.ts";
import { selectedUploadIds, selectedOperations } from "../planning/selected-inputs.ts";
import { acceptedHumanLoopUserTexts, type RuntimeHumanLoopAnswer, type RuntimeUserAuthorityContext } from "./user-authority.ts";
import { randomUUID } from "node:crypto";
import type { ExecutionPlan, PlanStep } from "../planning/contracts.ts";
import { pendingUploadPeers, type WorkTransitionContext } from "../planning/work-transition.ts";
import { proposeTemporalScopeRevision, type CanonicalRunState } from "./canonical-run-state.ts";
import type { CapabilityGrant, ModelAdapter, RuntimeEvent, RuntimeEventSink } from "./contracts.ts";
import type { RuntimeResultRecord } from "./runtime-result.ts";
import { AppError } from "../shared/errors.ts";
import { prepareResolver, resolverScope, type ResolverDecisions } from "./resolver-module.ts";
import { currentUploadObservation } from "./source-evidence.ts";
import { usedResolverAttempts } from "./conversation-resolution.ts";
import { CONVERSATION_TURN_RESOLUTION_ATTEMPTS } from "./resolver-binding.ts";
import { observationHash } from "./observation-identity.ts";
import { parseJsonRecord } from "./tool-result-evidence.ts";
import { requestDecision } from "./decision-request.ts";
import { renderPromptBlocks } from "./prompt-sections.ts";
import { assembleStageContext } from "./stage-context-assembly.ts";
import { turnUploadCatalog } from "./turn-uploads.ts";

/** A replacement must have one unambiguous current source. Never widen the Step
 * grant to inspect a different file before re-admission. */
export function reviewableUpload(state: CanonicalRunState, plan: ExecutionPlan, step: PlanStep, grant: CapabilityGrant,
  { resolver }: ResolverDecisions, answers: readonly RuntimeHumanLoopAnswer[], journal: readonly RuntimeEvent[]) {
  const turn = state.intent.turnResolution;
  const ids = step.executionBinding.requiredUploadedSourceIds;
  if (!turn || turn.source === "deterministic" || resolver.descriptor.kind !== "model"
      || !resolver.descriptor.purposes.includes("input_conflict") || !grant.allowedToolNames.has("read_source")
      || !ids?.length || ids.length !== 1 || !selectedUploadIds(turn)?.includes(ids[0]!)
      || !pendingUploadPeers(plan, step, ids[0]!)) return;
  const source = grant.uploadedSources.find(s => s.id === ids[0] && s.status === "ready");
  const alternatives = grant.uploadedSources.filter(s => s.status === "ready" && !selectedUploadIds(turn)?.includes(s.id));
  if (!source || !alternatives.length) return;
  const text = state.intent.amendments?.at(-1)?.text ?? state.intent.userInput;
  // Explicit identity constraints cannot be removed by an internal correction.
  if (answers.some(answer => answer.selectedOptions?.some(option => option.identityRefs?.includes(source.id))
      || answer.question.fields?.some(field => {
        const ids = field.valueType === "source_files" && parseJsonRecord(answer.value)?.[field.id];
        return Array.isArray(ids) && ids.includes(source.id);
      }))) return;
  if ([state.intent.userInput, ...turn.userConstraints, ...acceptedHumanLoopUserTexts(answers)].some(value => value.includes(source.id) || value.includes(source.originalName))) return;
  const basis = observationHash({ intent: state.intent.id, text, source: source.id, version: source.sha256 });
  const events = journal.slice(journal.findLastIndex(e => e.type === "human_loop.answered") + 1);
  if (events.some(e => e.type === "conversation.turn.attempt_started" && e.data.conflictBasis === basis)) return;
  const used = usedResolverAttempts(events);
  if (used >= CONVERSATION_TURN_RESOLUTION_ATTEMPTS) return;
  return { source, alternatives, text, turn, basis, used };
}

interface InputConflictContext {
  state: CanonicalRunState; plan: ExecutionPlan; step: PlanStep; grant: CapabilityGrant; decisions: ResolverDecisions;
  context: WorkTransitionContext; records: readonly RuntimeResultRecord[]; events: readonly RuntimeEvent[];
  answers: readonly RuntimeHumanLoopAnswer[];
  runSourceIds: string[]; emit: RuntimeEventSink; model: ModelAdapter; signal?: AbortSignal; checkAccess: () => Promise<void>;
  authority: RuntimeUserAuthorityContext;
}

export async function reviewInputConflict(input: InputConflictContext) {
  if (input.context.request.kind === "report_semantic_conflict" && "pointers" in input.context.request) {
    if (input.context.request.pointers.includes("/temporalScope")) return reviewTemporalScope(input);
    return reviewUploadScopes(input);
  }
  const { state, plan, step, grant, decisions, context: { request, toolEvidence } } = input;
  const current = reviewableUpload(state, plan, step, grant, decisions, input.answers, input.events);
  if (!current || request.kind !== "report_semantic_conflict" || "pointers" in request || !current.text.includes(request.userQuote))
    throw new AppError("BAD_REQUEST", "The conflict must identify an active user instruction and a reviewable input.", 422);
  const { source, alternatives, text, turn, basis, used } = current;
  const facts = input.records.flatMap(record => {
    if (record.kind !== "tool" || record.producer.stepId !== step.id || record.producer.toolName !== "read_source"
      || !toolEvidence.some(c => c.toolName === "read_source" && !c.isError && c.operationStatus === "succeeded"
        && c.toolCallId === record.producer.toolCallId && c.resultRef?.resultId === record.ref.resultId)
      || !currentUploadObservation("read_source", record.payload.content, [source])) return [];
    const chunks = parseJsonRecord(record.payload.content)?.chunks;
    return Array.isArray(chunks) ? chunks.filter(c => c.content.includes(request.evidenceQuote))
      .map(c => ({ index: c.chunkIndex, version: c.sha256, result: record.ref.resultId })) : [];
  });
  if (!facts.length) throw new AppError("BAD_REQUEST", "Quote the conflicting text in a successful current read of this input.", 422);
  const catalog = turnUploadCatalog([source, ...alternatives], input.runSourceIds);
  const stage = assembleStageContext({ scope: { runId: state.runId, canonicalRevision: state.revision, phase: "planning" },
    required: [
      { key: "instruction", sourceId: "intent:user", role: "input", value: text },
      { key: "selected", sourceId: "intent:selected", role: "facts", value: { id: source.id, constraints: turn.userConstraints,
        operations: selectedOperations(turn).filter(c => c.sourceId === source.id) } },
      { key: "choices", sourceId: "run:uploads", role: "candidate", value: catalog },
      { key: "dispute", sourceId: "result:" + facts[0]!.result, role: "unresolved", value: { ...request, read: facts[0] } },
    ], supporting: {} });
  const prepared = prepareResolver(decisions.resolver, { purpose: "input_conflict", userText: text,
    facts: stage.view, hasHistory: true, reconstructing: false, historyReviewOnly: false });
  if (prepared.kind !== "model") throw new AppError("CONFLICT", "Input conflict requires the owning Resolver", 409);
  const system = renderPromptBlocks([{ key: "resolver.conflict", stability: "stable", content: prepared.prompt.instructions }]);
  const requestId = "conversation-turn:" + randomUUID();
  const name = "resolve_input_conflict";
  const response = await requestDecision(input.signal, input.emit, { type: "conversation.turn.attempt_started",
    data: { attempt: used + 1, requestId, conflictBasis: basis, privateDecisionScope: resolverScope(decisions.resolver, "input_conflict") } },
    () => input.model.complete({ runId: requestId, phase: "planning", systemPrompt: system.content, systemPromptSections: system.promptSections,
      runtimeContext: { id: requestId, phase: "planning", ...renderPromptBlocks([{ key: "runtime.base", content: JSON.stringify(stage.view),
        contextNeeds: stage.needs, contextSources: stage.sources }]) }, messages: [],
      tools: [{ name, description: "Select the source for this role. Its current ID retains the original choice.",
        inputSchema: { type: "object", required: ["id"], additionalProperties: false,
          properties: { id: { type: "string", enum: catalog.map(s => s.id) } } } }], toolChoice: { name },
    }, input.signal), input.checkAccess);
  const call = response.toolCalls[0];
  const args = parseJsonRecord(call?.arguments);
  const chosen = [source, ...alternatives].find(s => s.id === args?.id);
  if (!chosen || !args || Object.keys(args).length !== 1 || response.toolCalls.length !== 1 || call?.name !== name
      || response.finishReason === "length" || response.finishReason === "error")
    throw new AppError("PLANNING_ERROR", "Input conflict was not resolved", 422, { semanticReviewStopped: true });
  if (chosen.id === source.id) {
    await input.emit({ type: "conversation.input.retained", data: { requestId, conflictBasis: basis } });
    throw new AppError("BAD_REQUEST", "The Resolver retained the current input. Address the actual evidence gap or report the limitation.", 422, { inputRetained: true });
  }
  const updated: CanonicalRunState = { ...state, intent: { ...state.intent, revision: state.intent.revision + 1,
    turnResolution: { ...turn, inputs: turn.inputs.map(item => item.kind === "upload" && item.id === source.id
      ? { ...item, id: chosen.id, sha256: chosen.sha256 } : item) } } };
  return { kind: "input" as const, updated, from: source.id, to: chosen.id, requestId, basis, resultId: facts[0]!.result };
}

/** A view of existing canonical obligations, not a new decision or authority.
 * Completed/running peers cannot have their effective premises rewritten.
 */
export function reviewableUploadScopes(state: CanonicalRunState, plan: ExecutionPlan, step: PlanStep, grant: CapabilityGrant,
  { resolver }: ResolverDecisions, journal: readonly RuntimeEvent[]) {
  const turn = state.intent.turnResolution;
  if (!turn || turn.source === "deterministic" || resolver.descriptor.kind !== "model"
    || !resolver.descriptor.purposes.includes("input_conflict")) return [];
  const active = journal.slice(journal.findLastIndex(e => e.type === "human_loop.answered") + 1);
  if (usedResolverAttempts(active) >= CONVERSATION_TURN_RESOLUTION_ATTEMPTS) return [];
  return turn.inputs.flatMap((item, index) => {
    if (item.kind !== "upload" || !step.executionBinding.requiredUploadedSourceIds?.includes(item.id)
      || !pendingUploadPeers(plan, step, item.id)) return [];
    const source = grant.uploadedSources.find(s => s.id === item.id && s.status === "ready" && s.sha256 === item.sha256);
    if (!source) return [];
    return item.scopes?.flatMap((scope, member) => {
      const basis = observationHash({ text: state.intent.userInput, amendments: state.intent.amendments,
        source: source.id, version: source.sha256, scope });
      if (active.some(e => e.type === "conversation.turn.attempt_started"
        && Array.isArray(e.data.scopeConflictBases) && e.data.scopeConflictBases.includes(basis))) return [];
      return [{ pointer: "/inputs/" + index + "/scopes/" + member, source, scope, basis }];
    }) ?? [];
  });
}

async function reviewUploadScopes(input: InputConflictContext) {
  const { state, plan, step, grant, context: { request, toolEvidence } } = input;
  if (request.kind !== "report_semantic_conflict" || !("pointers" in request)) throw new AppError("BAD_REQUEST", "Select disputed obligations", 422);
  const offered = reviewableUploadScopes(state, plan, step, grant, input.decisions, input.events);
  const disputed = offered.filter(row => Array.from(request.pointers).includes(row.pointer));
  if (!disputed.length || disputed.length !== request.pointers.length)
    throw new AppError("BAD_REQUEST", "Select current reviewable content obligations only", 422);
  // A scope dispute is about user semantics, not missing prose. Require an
  // actual successful use of each current input, but do not demand the very
  // full-text read being disputed.
  const observations = input.records.flatMap(record => {
    if (record.kind !== "tool" || record.producer.stepId !== step.id || !record.producer.toolName
      || !toolEvidence.some(c => c.toolCallId === record.producer.toolCallId && c.resultRef?.resultId === record.ref.resultId
        && c.toolName === record.producer.toolName && c.operationStatus === "succeeded" && c.invocationStatus === "completed" && !c.isError)) return [];
    const observation = currentUploadObservation(record.producer.toolName, record.payload.content, disputed.map(row => row.source));
    return observation ? [{ ...observation, result: record.ref, toolName: record.producer.toolName }] : [];
  });
  if (disputed.some(row => !observations.some(o => o.sourceId === row.source.id)))
    throw new AppError("BAD_REQUEST", "A disputed obligation needs a successful current use of its input", 422);
  const basis = observationHash(disputed.map(row => row.basis).sort());
  const products = Object.values(state.targets).flatMap(target =>
    (target.artifactBindings ?? (target.artifactBinding ? [target.artifactBinding] : [])).filter(binding => binding.stepId === step.id));
  const producers = new Set(products.map(binding => binding.observedByToolCallId));
  const processing = input.records.filter(record => record.kind === "tool" && record.producer.stepId === step.id
    && record.producer.toolCallId !== undefined && producers.has(record.producer.toolCallId) && toolEvidence.some(call => call.toolCallId === record.producer.toolCallId
      && call.toolName === record.producer.toolName && call.resultRef?.resultId === record.ref.resultId && call.operationStatus === "succeeded" && call.invocationStatus === "completed" && !call.isError))
    .map(record => ({ result: record.ref, sha256: record.payload.sha256, toolName: record.producer.toolName, content: record.payload.content }));
  const stage = assembleStageContext({ scope: { runId: state.runId, canonicalRevision: state.revision, phase: "planning" },
    required: [
      { key: "authority", sourceId: "intent:user", role: "input", value: input.authority },
      { key: "disputed", sourceId: "intent:inputs", role: "facts", value: disputed.map(({ pointer, source, scope }) =>
        ({ pointer, source: { id: source.id, sha256: source.sha256, name: source.originalName }, obligation: { ...scope, definition: uploadCoverageDefinitions[scope.kind] } })) },
      { key: "observations", sourceId: "result:source-use", role: "facts", value: observations },
      { key: "products", sourceId: "canonical:targets", role: "facts", value: products },
      ...processing.map((value, index) => ({ key: "processing" + index, sourceId: value.result.resultId, role: "facts" as const, value })),
      { key: "dispute", sourceId: "execution:conflict", role: "unresolved", value: { reason: request.reason } },
    ], supporting: {} });
  const prepared = prepareResolver(input.decisions.resolver, { purpose: "input_conflict", userText: state.intent.userInput,
    facts: stage.view, hasHistory: true, reconstructing: false, historyReviewOnly: false });
  if (prepared.kind !== "model") throw new AppError("CONFLICT", "The original Resolver owns obligation correction", 409);
  const system = renderPromptBlocks([{ key: "resolver.conflict", stability: "stable", content: prepared.prompt.instructions }]);
  const requestId = "conversation-turn:" + randomUUID(), name = "resolve_input_conflict";
  const response = await requestDecision(input.signal, input.emit, { type: "conversation.turn.attempt_started",
    data: { requestId, conflictBasis: basis, scopeConflictBases: disputed.map(row => row.basis),
      privateDecisionScope: resolverScope(input.decisions.resolver, "input_conflict") } }, () => input.model.complete({
        runId: requestId, phase: "planning", systemPrompt: system.content, systemPromptSections: system.promptSections,
        runtimeContext: { id: requestId, phase: "planning", ...renderPromptBlocks([{ key: "runtime.base",
          content: JSON.stringify(stage.view), contextNeeds: stage.needs, contextSources: stage.sources }]) }, messages: [],
        tools: [{ name, description: "Withdraw only disputed interpretations unsupported by the user request. [] retains all obligations. No other decision changes.",
          inputSchema: { type: "object", additionalProperties: false, required: ["withdraw", "explanation"], properties: {
            explanation: { type: "string", minLength: 1, maxLength: 500,
              description: "Brief decision explanation grounded in the user request, so execution can address the retained obligation or use the correction." },
            withdraw: { type: "array", maxItems: disputed.length, uniqueItems: true,
              items: { type: "string", enum: disputed.map(row => row.pointer) } },
          } } }], toolChoice: { name },
      }, input.signal), input.checkAccess);
  const call = response.toolCalls[0], args = parseJsonRecord(call?.arguments);
  if (response.toolCalls.length !== 1 || call?.name !== name || response.finishReason !== "tool_calls"
    || !args || Object.keys(args).length !== 2 || typeof args.explanation !== "string" || !args.explanation.trim()
    || args.explanation.length > 500 || !Array.isArray(args.withdraw)
    || new Set(args.withdraw).size !== args.withdraw.length || args.withdraw.some(p => !Array.from(request.pointers).includes(p)))
    throw new AppError("PLANNING_ERROR", "Invalid obligation correction", 422, { semanticReviewStopped: true });
  const withdraw = args.withdraw as string[];
  if (!withdraw.length) {
    await input.emit({ type: "conversation.input.retained", data: { requestId, conflictBasis: basis, pointers: request.pointers, explanation: args.explanation } });
    throw new AppError("BAD_REQUEST", "The Resolver retained the disputed obligations: " + args.explanation, 422,
      { retainedPointers: request.pointers });
  }
  const withdrawn = disputed.filter(row => withdraw.includes(row.pointer));
  const turn = state.intent.turnResolution!;
  const updated: CanonicalRunState = { ...state, intent: { ...state.intent, revision: state.intent.revision + 1,
    turnResolution: { ...turn, inputs: turn.inputs.map((item, index) => item.kind !== "upload" ? item : {
      ...item, scopes: item.scopes?.filter((_, member) => !withdraw.includes("/inputs/" + index + "/scopes/" + member)),
    }) } } };
  return { kind: "scope" as const, updated, requestId, basis, explanation: args.explanation, pointers: withdraw,
    sourceIds: [...new Set(withdrawn.map(row => row.source.id))], resultId: observations[0]!.result.resultId };
}

/** The Resolver owns an adopted interpretation. Its attempts and current
 * authority are Run facts, so replacing a leaf cannot reopen this decision. */
export function reviewableTemporalScope(state: CanonicalRunState, step: PlanStep,
  { resolver }: ResolverDecisions, events: readonly RuntimeEvent[]) {
  const scope = state.intent.turnResolution?.temporalScope;
  if (!scope || !state.intent.runtimeClock || state.intent.turnResolution?.source === "deterministic"
    || resolver.descriptor.kind !== "model" || !resolver.descriptor.purposes.includes("input_conflict")
    || scope.targetIds?.length && !scope.targetIds.some(id => step.executionBinding.targetIds.includes(id))) return;
  const active = events.slice(events.findLastIndex(e => e.type === "human_loop.answered") + 1);
  const used = usedResolverAttempts(active);
  const basis = observationHash({ intent: state.intent.id, text: state.intent.userInput, amendments: state.intent.amendments, scope });
  if (used >= CONVERSATION_TURN_RESOLUTION_ATTEMPTS || active.some(e => e.type === "conversation.turn.attempt_started"
    && e.data.conflictBasis === basis)) return;
  return { scope, basis, used };
}

async function reviewTemporalScope(input: InputConflictContext) {
  const { state, step, context: { request, toolEvidence } } = input;
  const current = reviewableTemporalScope(state, step, input.decisions, input.events);
  if (!current || request.kind !== "report_semantic_conflict" || !("pointers" in request)
    || request.pointers.length !== 1 || request.pointers[0] !== "/temporalScope")
    throw new AppError("BAD_REQUEST", "No current temporal interpretation is eligible for review", 422);
  const bound = new Set(step.executionBinding.inputResultRefs?.map(ref => ref.resultId));
  const observations = input.records.filter(record => bound.has(record.ref.resultId) || toolEvidence.some(call =>
    call.resultRef?.resultId === record.ref.resultId && call.operationStatus === "succeeded" && call.invocationStatus === "completed" && !call.isError));
  const stage = assembleStageContext({ scope: { runId: state.runId, canonicalRevision: state.revision, phase: "planning" }, required: [
    { key: "authority", sourceId: "intent:user", role: "input", value: input.authority },
    { key: "interpretation", sourceId: "intent:temporalScope", role: "facts", value: { clock: state.intent.runtimeClock, scope: current.scope } },
    ...observations.map((record, index) => ({ key: "evidence" + index, sourceId: record.ref.resultId, role: "facts" as const,
      value: { ref: record.ref, sha256: record.payload.sha256, content: record.payload.content } })),
    { key: "dispute", sourceId: "execution:conflict", role: "unresolved", value: { reason: request.reason } },
  ], supporting: {} });
  const prepared = prepareResolver(input.decisions.resolver, { purpose: "input_conflict", userText: state.intent.userInput,
    facts: stage.view, hasHistory: true, reconstructing: false, historyReviewOnly: false });
  if (prepared.kind !== "model") throw new AppError("CONFLICT", "The original Resolver owns temporal correction", 409);
  const system = renderPromptBlocks([{ key: "resolver.conflict", stability: "stable", content: prepared.prompt.instructions }]);
  const requestId = "conversation-turn:" + randomUUID(), name = "resolve_input_conflict";
  const inputSchema = { type: "object", additionalProperties: false, required: ["scope", "explanation"], properties: {
    scope: { anyOf: [MODEL_TEMPORAL_SCOPE_SCHEMA, { type: "null" }] },
    explanation: { type: "string", minLength: 1, maxLength: 500 },
  } };
  const response = await requestDecision(input.signal, input.emit, { type: "conversation.turn.attempt_started", data: {
    attempt: current.used + 1, requestId, conflictBasis: current.basis,
    privateDecisionScope: resolverScope(input.decisions.resolver, "input_conflict"),
  } }, () => input.model.complete({ runId: requestId, phase: "planning", systemPrompt: system.content, systemPromptSections: system.promptSections,
    runtimeContext: { id: requestId, phase: "planning", ...renderPromptBlocks([{ key: "runtime.base", content: JSON.stringify(stage.view),
      contextNeeds: stage.needs, contextSources: stage.sources }]) }, messages: [], tools: [{ name,
      description: "Review only the disputed adopted time interpretation. scope=null retains it. Otherwise select its corrected interpretation from authoritative user wording and authorized evidence. Keep every other decision and constraint. Runtime binds the version and computes dates.",
      inputSchema }], toolChoice: { name },
  }, input.signal), input.checkAccess);
  const call = response.toolCalls[0], args = parseJsonRecord(call?.arguments);
  if (response.toolCalls.length !== 1 || call?.name !== name || response.finishReason !== "tool_calls"
    || !args || !z.fromJSONSchema(inputSchema as Parameters<typeof z.fromJSONSchema>[0]).safeParse(args).success || !String(args.explanation).trim())
    throw new AppError("PLANNING_ERROR", "Invalid temporal interpretation correction", 422, { semanticReviewStopped: true });
  if (args.scope === null) {
    await input.emit({ type: "conversation.input.retained", data: { requestId, conflictBasis: current.basis,
      pointers: ["/temporalScope"], explanation: args.explanation } });
    throw new AppError("BAD_REQUEST", "The Resolver retained the time interpretation: " + args.explanation, 422,
      { retainedPointers: ["/temporalScope"] });
  }
  const revision = { expectedVersion: current.scope.interpretationVersion ?? 1,
    scope: args.scope as Readonly<Record<string, unknown>>, reason: String(args.explanation),
    evidenceRefs: observations.map(record => record.ref.resultId) };
  let updated: CanonicalRunState;
  try {
    updated = proposeTemporalScopeRevision(state, revision);
    if (updated.intent.turnResolution?.temporalScope?.corrections?.at(-1)?.rangeChanged !== true)
      throw new Error("The interval is already adopted; retain it instead of revising its version");
  } catch (error) {
    throw new AppError("PLANNING_ERROR", error instanceof Error ? error.message : "Invalid time correction", 422, { semanticReviewStopped: true });
  }
  return { kind: "temporal" as const, updated, revision, requestId, basis: current.basis,
    explanation: String(args.explanation), pointers: ["/temporalScope"], resultId: observations[0]?.ref.resultId };
}
