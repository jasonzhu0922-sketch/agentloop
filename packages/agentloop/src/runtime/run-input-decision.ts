import { inputUseKeys } from "../planning/selected-inputs.ts";
import { selectedTurnResults } from "./runtime-result.ts";
import { isDeepStrictEqual } from "node:util";
import { bindHistory, historyChoices, resolverInputs, priorGoalView } from "./resolver-history.ts";
import { parseResolverTimeRequirements, prepareResolverTimeRequirements } from "./resolver-time-requirements.ts";
import type { ConversationWorkingSet, ConversationTurnResolution } from "../planning/contracts.ts";
import { uploadChoices, type TurnUploadCatalog } from "./turn-uploads.ts";
import { prepareResolver, type ResolverDecisions } from "./resolver-module.ts";
import { checkDecisionCancellation, requestDecision } from "./decision-request.ts";
import type { ModelAdapter, ModelMessage, RuntimeEvent, RuntimeEventSink } from "./contracts.ts";
import type { CanonicalRunState } from "./canonical-run-state.ts";
import type { RunInputMessage } from "./run-input-repository.ts";
import { AppError } from "../shared/errors.ts";
import { runInputControl } from "./run-input-control.ts";
import { groundDeliveryFormats, resolveTaskIntent } from "./conversation-task-intent.ts";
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
  readonly selection?: Pick<ConversationTurnResolution, "inputs">;
  readonly time?: ReturnType<typeof prepareResolverTimeRequirements>;
}

/** Semantic decisions only. This call cannot execute Tools or grant permissions. */
export async function decideRunInput(input: {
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
  feedback?: readonly { feedback: string; decision?: unknown }[];
}): Promise<RunInputDecision> {
  const { text: _text, ...messageIdentity } = input.message;
  const state = input.state;
  const previous = state?.intent.turnResolution;
  // Preserve user authority and all progress (including closed gaps). The
  // interpretation is replaceable. Do not repeat it via task understanding,
  // planning policy and the derived execution graph.
  const facts = state ? {
    revision: state.revision, phase: state.phase,
    priorUserMessages: state.intent.userInput,
    previousInterpretation: previous && {
      effectiveGoal: previous.effectiveGoal, userConstraints: previous.userConstraints,
      taskIntent: previous.taskIntent, inputs: previous.inputs, temporalScope: previous.temporalScope,
      temporalRoles: previous.temporalRoles, requiredCapabilityReferences: previous.requiredCapabilityReferences,
      requiredToolSourceIds: state.intent.requiredToolSourceIds,
    },
    targets: state.targets, steps: state.steps, gaps: state.gaps,
  } : undefined;
  const uploads = input.uploads ?? [];
  const choices = uploadChoices(uploads);
  const directories = input.directories ?? [];
  const { files, goals, results, workspace } = historyChoices(input.workset);
  const control = runInputControl(choices, { files: new Set(files.keys()), goals: new Set(goals.keys()),
    results: new Set(results.keys()), workspace: new Set(workspace.keys()) }, directories.map(d => d.id), !!previous?.targetRunId,
    uploadChoices(uploads.filter(s => s.attachedToThisRun)));
  const currentUserMessage: ModelMessage = { role: "user", content: input.message.text };
  const declarations = assembleStageContext({ scope: { runId: input.message.runId, messageId: input.message.id,
    messageSeq: input.message.seq, canonicalRevision: input.state?.revision, phase: "run_input" }, required: [
    { key: "messageText", sourceId: "run-input:exact-user-message", role: "input", carrier: "native", value: input.message.text },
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
  const submit = async () => {
    if (prepared.kind === "proposal") return prepared.proposal.arguments;
    const steeringInstructions = renderPromptBlocks([{ key: "resolver.steer", stability: "stable", content: prepared.prompt.instructions }]);
    const response = await requestDecision(input.signal, input.emit, input.started ??
      { type: "run.input.decision_attempt_started", data: { messageId: input.message.id, requestId: input.requestId } },
      () => input.model.complete({
        runId: input.message.runId,
        phase: "planning",
        systemPrompt: steeringInstructions.content, systemPromptSections: steeringInstructions.promptSections,
        runtimeContext: { id: input.requestId ?? `${input.message.runId}:input:${input.message.seq}`, phase: "planning",
          ...renderPromptBlocks([{ key: "runtime.base", content: JSON.stringify(encodeSelectedContext(selected, declarations.primaryKeys).view),
            contextNeeds: declarations.needs, contextSources: declarations.sources }]) },
        messages: [currentUserMessage],
        tools: [control.tool], toolChoice: { name: control.tool.name },
      }, input.signal));
    const call = response.toolCalls[0];
    if (response.finishReason === "length" || response.finishReason === "error" || response.toolCalls.length !== 1 || call?.name !== control.tool.name)
      throw new AppError("PLANNING_ERROR", "Input decision must be one complete structured response", 422);
    return call.arguments;
  };
  const candidate = await submit();
  checkDecisionCancellation(input.signal);
  const draft = control.parse(candidate);
  if (draft.kind !== "amend") return { kind: draft.kind === "progress_question" ? "answer" : draft.kind, explanation: draft.explanation };
  const { inputs, timeRequirements, ...value } = draft;
  const { intent: proposal, diagnostics } = value.taskIntent === null
    ? { intent: previous?.taskIntent, diagnostics: [] }
    : resolveTaskIntent(value.taskIntent, "execute", value.effectiveGoal);
  const intent = proposal && (value.taskIntent === null ? proposal
    : groundDeliveryFormats(proposal, [input.message.text], previous?.taskIntent));
  if (!intent) throw new AppError("PLANNING_ERROR",
    diagnostics.map(diagnostic => diagnostic.expected).join("\n") || "An amendment must preserve or replace the delivery inventory.",
    422, { decision: draft, planDiagnostics: diagnostics });
  let time: RunInputDecision["time"];
  if (timeRequirements) {
    if (!state?.intent.runtimeClock) throw new AppError("PLANNING_ERROR", "A time revision requires the Run clock", 422);
    const parsed = parseResolverTimeRequirements(timeRequirements, state.intent.runtimeClock, intent.deliverables.map(file => file.targetId));
    if (parsed.diagnostics.length || parsed.requirements.some(item => !input.message.text.includes(item.expression)))
      throw new AppError("PLANNING_ERROR", "Use the time condition in the current message", 422, { planDiagnostics: parsed.diagnostics });
    time = prepareResolverTimeRequirements(parsed.requirements);
  }
  let selection: RunInputDecision["selection"];
  if (inputs && inputs !== "keep") {
    const edits = intent.deliverables.filter(file => file.action === "modify" || file.action === "transform").map(file => file.targetId);
    const bound = bindHistory(input.workset, "new_goal", undefined, inputs, uploads, directories.map(d => d.id), [input.message.text], edits);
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
  if (previous && !value.detachPriorGoal && !time && sameGoal && isDeepStrictEqual(value.userConstraints, previous.userConstraints) && isDeepStrictEqual(intent, previous.taskIntent)
      && (!selection || isDeepStrictEqual(inputUseKeys(selection.inputs), inputUseKeys(previous.inputs))))
    throw new AppError("PLANNING_ERROR", "This amendment changes nothing. Update the affected decision.", 422);
  if (selection && selectedTurnResults(previous).length && !selectedTurnResults(selection).length && sameGoal)
    throw new AppError("PLANNING_ERROR", "The previous goal still describes the old input. State the operation on the replacement.", 422);
  const delivery = selection && intent.deliverables.length === 1 && intent.deliverables[0].surface === "conversation"
    ? { ...intent, deliverables: [{ ...intent.deliverables[0], purpose: value.effectiveGoal }] } : intent;
  return { ...value, selection, time, taskIntent: delivery };
}
