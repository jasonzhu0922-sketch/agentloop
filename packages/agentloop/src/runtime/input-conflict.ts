import { selectedUploadIds, selectedOperations } from "../planning/selected-inputs.ts";
import { acceptedHumanLoopUserTexts, type RuntimeHumanLoopAnswer } from "./user-authority.ts";
import { randomUUID } from "node:crypto";
import type { ExecutionPlan, PlanStep } from "../planning/contracts.ts";
import { pendingUploadPeers, type WorkTransitionContext } from "../planning/work-transition.ts";
import type { CanonicalRunState } from "./canonical-run-state.ts";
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

export async function reviewInputConflict(input: {
  state: CanonicalRunState; plan: ExecutionPlan; step: PlanStep; grant: CapabilityGrant; decisions: ResolverDecisions;
  context: WorkTransitionContext; records: readonly RuntimeResultRecord[]; events: readonly RuntimeEvent[];
  answers: readonly RuntimeHumanLoopAnswer[];
  runSourceIds: string[]; emit: RuntimeEventSink; model: ModelAdapter; signal?: AbortSignal; checkAccess: () => Promise<void>;
}) {
  const { state, plan, step, grant, decisions, context: { request, toolEvidence } } = input;
  const current = reviewableUpload(state, plan, step, grant, decisions, input.answers, input.events);
  if (!current || request.kind !== "report_semantic_conflict" || !current.text.includes(request.userQuote))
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
  return { updated, from: source.id, to: chosen.id, requestId, basis, resultId: facts[0]!.result };
}
