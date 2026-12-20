import { isDeepStrictEqual } from "node:util";
import { uploadContextInputs, uploadChoices, uploadChoiceSchema, validUploadChoice, type TurnUploadCatalog } from "./turn-uploads.ts";
import type { ModelAdapter, ModelMessage } from "./contracts.ts";
import type { CanonicalRunState } from "./canonical-run-state.ts";
import type { RunInputMessage } from "./run-input-repository.ts";
import { AppError } from "../shared/errors.ts";
import { nullableJsonSchema } from "../shared/json-schema.ts";
import { groundDeliveryFormats, RESOLVER_TASK_INTENT_SCHEMA, resolveTaskIntent } from "./conversation-task-intent.ts";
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
  readonly replaceWithUploadIds?: readonly string[];
}

/** Semantic decisions only. This call cannot execute Tools or grant permissions. */
export async function decideRunInput(input: {
  model: ModelAdapter;
  message: RunInputMessage;
  state?: CanonicalRunState;
  evidence: unknown;
  uploads?: TurnUploadCatalog;
  signal?: AbortSignal;
  feedback?: readonly { feedback: string; decision?: unknown }[];
}): Promise<RunInputDecision> {
  const { text: _text, ...messageIdentity } = input.message;
  const state = input.state;
  const previous = state?.intent.turnResolution;
  // Preserve user authority and all progress (including closed gaps). The
  // interpretation is replaceable. Do not repeat it via task understanding,
  // planning policy and the derived execution graph.
  const facts = state && previous ? {
    revision: state.revision, phase: state.phase,
    priorUserMessages: state.intent.userInput,
    previousInterpretation: {
      effectiveGoal: previous.effectiveGoal, userConstraints: previous.userConstraints,
      taskIntent: previous.taskIntent, inputMode: previous.inputMode,
      requiredUploadedSourceIds: previous.requiredUploadedSourceIds,
      targetResult: previous.targetResult, comparisonResults: previous.comparisonResults, targetArtifact: previous.targetArtifact,
      sourceBinding: previous.sourceBinding, requiredToolSourceIds: state.intent.requiredToolSourceIds,
    },
    targets: state.targets, steps: state.steps, gaps: state.gaps,
  } : state;
  const uploads = input.uploads ?? [];
  const choices = uploadChoices(uploads);
  const currentIds = uploadChoices(uploads.filter(file => file.attachedToThisRun));
  const currentUserMessage: ModelMessage = { role: "user", content: input.message.text };
  const declarations = assembleStageContext({ scope: { runId: input.message.runId, messageId: input.message.id,
    messageSeq: input.message.seq, canonicalRevision: input.state?.revision, phase: "run_input" }, required: [
    { key: "messageText", sourceId: "run-input:exact-user-message", role: "input", carrier: "native", value: input.message.text },
    ...uploadContextInputs(input.uploads ?? []),
    { key: "canonicalState", sourceId: "run-input:current-canonical-facts", role: "facts", value: facts, optional: true },
    { key: "validationFeedback", sourceId: "run-input:current-diagnostics", role: "unresolved", value: input.feedback ?? [] },
  ], supporting: { persistedEvidence: input.evidence, message: messageIdentity } });
  const selected = declarations.view;
  bindNativeContextSources(currentUserMessage, declarations.nativeSources);
  const response = await input.model.complete({
    runId: input.message.runId,
    phase: "planning",
    systemPrompt: [
      "Interpret one user message steering an active Run. Return exactly one submit_run_input_decision call.",
      "amend: the user changes or supplements the goal, scope, or execution constraints. Requests to finish, summarize now using existing evidence, or stop further acquisition change subsequent execution even when the delivery goal stays the same. Preserve every prior obligation unless the user explicitly supersedes it; retain missing facts as explicit caveats without claiming them verified. Provide the updated effectiveGoal and the full userConstraints. Preserve delivery identities for unchanged outputs. The Runtime revises and re-admits work before acting.",
      "progress_question: the user asks for information about the Run without directing future work. Answer only from persisted facts. An acknowledgement of a correction cannot answer a question.",
      "clarify: the message is ambiguous, contradicts an open HIL request, or requires a new attachment, source, permission, account or Runtime. Explain the precise missing decision. Never treat ordinary input as approval or an answer to a structured HIL request.",
      "cancel: only an explicit request to stop the current Run.",
      "The latest user message supersedes conflicting earlier instructions and interpretations. It cannot expand permissions.",
      "Use explanation as a concise user-visible answer/change explanation/question. Never claim an external action happened without its receipt.",
    ].join("\n"),
    runtimeContext: { id: `${input.message.runId}:input:${input.message.seq}`, phase: "planning",
      ...renderPromptBlocks([{ key: "runtime.base", content: JSON.stringify(encodeSelectedContext(selected, declarations.primaryKeys).view),
        contextNeeds: declarations.needs, contextSources: declarations.sources }]) },
    messages: [currentUserMessage],
    tools: [{ name: "submit_run_input_decision", description: "Submit a semantic input decision; no execution authority.", inputSchema: {
      type: "object", additionalProperties: false, required: ["kind", "explanation", "effectiveGoal", "userConstraints", "taskIntent",
        ...(choices.length ? ["inputSelection"] : [])], properties: {
        ...(choices.length ? { inputSelection: {
          description: "Choose the input requested by the latest user message. current_attachments replaces the previous subject with currentUserAttachments. keep retains the existing selection. Select individual IDs only for a subset or earlier files.",
          anyOf: [{ type: "string", enum: currentIds.length ? ["current_attachments", "keep"] : ["keep"] },
            { ...uploadChoiceSchema(choices, "Specific replacement files."), minItems: 1 }],
        } } : {}),
        kind: { type: "string", enum: ["amend", "progress_question", "clarify", "cancel"],
          description: "Classify the user's intent. A correction of the selected object changes the work even if the operation stays the same." }, explanation: { type: "string", minLength: 1, maxLength: 8000 },
        effectiveGoal: { type: ["string", "null"], description: "For amend, state the current operation and subject after the correction. Null for other decisions." }, userConstraints: nullableJsonSchema({ type: "array", items: { type: "string" } }),
        taskIntent: { description: "For amend, null explicitly preserves the canonical delivery inventory; an object replaces it in full. For other decisions use null.",
          anyOf: [{ type: "null" }, RESOLVER_TASK_INTENT_SCHEMA] },
      },
    } }], toolChoice: { name: "submit_run_input_decision" },
  }, input.signal);
  const call = response.toolCalls[0];
  if (response.finishReason === "length" || response.toolCalls.length !== 1 || call?.name !== "submit_run_input_decision"
    || call.arguments === null || typeof call.arguments !== "object" || Array.isArray(call.arguments)) throw new AppError("PLANNING_ERROR", "Input decision must be one complete structured response", 422);
  const { inputSelection, kind, explanation, effectiveGoal, userConstraints, taskIntent } = call.arguments as Record<string, unknown>;
  const value: Record<string, unknown> = { kind, explanation, effectiveGoal, userConstraints, taskIntent };
  if (!["amend", "progress_question", "clarify", "cancel"].includes(String(value.kind)) || typeof value.explanation !== "string"
    || !value.explanation.trim() || value.explanation.length > 8000) throw new AppError("PLANNING_ERROR", "Input decision is malformed", 422);
  if (value.kind === "progress_question" && (value.effectiveGoal != null || value.taskIntent != null || value.userConstraints != null)) {
    throw new AppError("PLANNING_ERROR", "progress_question requires a user question with no goal or constraint changes. Use amend for corrections.", 422);
  }
  const replacement = inputSelection === "current_attachments" ? currentIds
    : inputSelection === "keep" ? undefined : inputSelection;
  if (choices.length && inputSelection === undefined && (value.kind === "amend" || value.kind === "progress_question")) {
    throw new AppError("PLANNING_ERROR", "Choose inputSelection from the offered inputs. keep continues the old subject.", 422);
  }
  if (replacement !== undefined) {
    if (value.kind !== "amend" || !validUploadChoice(replacement, choices) || !replacement.length) {
      throw new AppError("PLANNING_ERROR", "Replacing an input requires amend and a nonempty selection of ready files.", 422);
    }
    value.replaceWithUploadIds = replacement;
  }
  // Replacing an input changes the subject. Reusing the prior goal verbatim
  // can direct execution back to a Result that is no longer bound.
  if (replacement && previous && typeof value.effectiveGoal === "string"
    && value.effectiveGoal.trim() === previous.effectiveGoal.trim()) {
    throw new AppError("PLANNING_ERROR", "The previous goal still describes the old input. State the operation on the selected replacement and retain only applicable constraints.", 422);
  }
  if (value.kind === "amend" && (typeof value.effectiveGoal !== "string" || !value.effectiveGoal.trim() || value.effectiveGoal.length > 16000
    || !Array.isArray(value.userConstraints) || value.userConstraints.some(v => typeof v !== "string" || v.length > 4000))) throw new AppError("PLANNING_ERROR", "Input amendment requires a complete goal and constraints", 422);
  if (value.kind === "amend") {
    const { intent: proposal, diagnostics } = value.taskIntent === null
      ? { intent: previous?.taskIntent, diagnostics: [] }
      : resolveTaskIntent(value.taskIntent, "execute", value.effectiveGoal as string);
    const intent = proposal && (value.taskIntent === null ? proposal
      : groundDeliveryFormats(proposal, [input.message.text], previous?.taskIntent));
    if (!intent) throw new AppError("PLANNING_ERROR",
      diagnostics.map(diagnostic => diagnostic.expected).join("\n") || "An amendment must preserve or replace the delivery inventory.",
      422, { decision: value, planDiagnostics: diagnostics });
    if (previous && !replacement && value.effectiveGoal === previous.effectiveGoal
      && isDeepStrictEqual(value.userConstraints, previous.userConstraints) && isDeepStrictEqual(intent, previous.taskIntent)) {
      throw new AppError("PLANNING_ERROR", "This amendment changes nothing. Select the corrected input or update the changed requirement. If unclear, ask for clarification.", 422);
    }
    if (replacement && (value.taskIntent === null || (intent.deliverables.length === 1
      && previous?.taskIntent.deliverables.length === 1
      && intent.deliverables[0].purpose === previous.taskIntent.deliverables[0].purpose))) {
      if (intent.deliverables.length !== 1) throw new AppError("PLANNING_ERROR", "Update the affected delivery purposes for the replacement inputs.", 422);
      return { ...value, taskIntent: { ...intent, deliverables: [{ ...intent.deliverables[0], purpose: value.effectiveGoal }] } } as unknown as RunInputDecision;
    }
    return { ...value, taskIntent: intent } as unknown as RunInputDecision;
  }
  // The model classifies the user's message. The queue records our disposition.
  return { kind: value.kind === "progress_question" ? "answer" : value.kind as "clarify" | "cancel", explanation: value.explanation };
}
