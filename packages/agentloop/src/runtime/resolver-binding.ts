import { selectedUploadIds, directoryBinding, selectedOperations, hasSelectedFile } from "../planning/selected-inputs.ts";
import { mergeTemporalRoles, sameTimeTargets, resolverCapacity, parseResolverTimeRequirements, prepareResolverTimeRequirements } from "./resolver-time-requirements.ts";
import { validHistoryPath } from "./history-search-index.ts";
import { planDiagnosticAt, planDiagnostic, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import { resolveUploadCoverage } from "./source-evidence.ts";
import { isMemoryApplicability } from "./memory-plugin.ts";
import { turnUploadCatalog, uploadChoices } from "./turn-uploads.ts";
import { isAbsolute } from "node:path";
import { parseCapabilityReferenceEntries, parseRequiredCapabilityReferences, uniqueCapabilityReferences } from "../planning/capability-requirements.ts";
import { UNGROUNDED_METHOD } from "./method-references.ts";
import { methodGroundingDiagnostics, priorMethodAuthority } from "./resolver-methods.ts";
import type { ConversationTurnRelation, TurnInput, ConversationArtifactReference, ConversationTurnResolution, ConversationEvidenceStrategy, ConversationSourceBinding, ConversationWorkingSet, PlanningToolSummary, StructuredUserRequirement } from "../planning/contracts.ts";
import { parseRuntimeResultRef, selectedTurnResults } from "./runtime-result.ts";
import { type WorkPolicy } from "./work-policy.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";
import { catalogNeedsContract } from "./catalog-needs.ts";
import { type RuntimeCapabilitySnapshot } from "./capability-snapshot.ts";
import { type ConversationTaskIntent } from "./task-intent.ts";
import type { ModelResponse, ModelToolDefinition, RuntimeEvent, UploadedSourceSummary, VisibleDirectoryGrant } from "./contracts.ts";
import { type RuntimeResultRef } from "./runtime-result.ts";
import { acceptedHumanLoopUserTexts, type RuntimeUserAuthorityContext } from "./user-authority.ts";
import { bindUserConstraints, currentUserClauses, inheritedConstraintClauses } from "./resolver-constraints.ts";
import { isHistoryDiagnostic } from "./resolver-edits.ts";
import { historyChoices, bindHistory, resumableRequest } from "./resolver-history.ts";
import type { ConversationHistoryDiscovery } from "./conversation-history-discovery.ts";
import { conversationGoalRunIds } from "./conversation-goals.ts";
import type { MemoryReadState } from "./memory-read-state.ts";
import type { InteractionMemoryProjection, MemoryIntentCandidate } from "./memory-plugin.ts";
import { resolverFixedPeriodChoices, parseDeferredDecisionObligations, parsePendingTemporalRequirements, parseTemporalRoles, parseRecurringTimeCondition, parseResolvedTemporalScope, type RuntimeClock, type ResolvedTemporalScope } from "./runtime-clock.ts";
import { conversationTaskMutatesArtifact, resolveTaskIntent, parseConversationTaskIntent } from "./conversation-task-intent.ts";
import { resolverControl, turnRelations, CONVERSATION_TURN_TOOL_NAME } from "./resolver-control.ts";
export { CONVERSATION_TURN_TOOL_NAME } from "./resolver-control.ts";
import { stringArrayField, optionalRecord } from "./decision-values.ts";

function hasCalendarLookup(context: ConversationIntentExternalContext) {
  return context.availableTools?.some(tool => tool.providesTemporalDefinition) === true;
}

function inheritedFixedPeriods(resolution: ConversationTurnResolution | undefined): string[] {
  return [resolution?.temporalScope, ...resolution?.temporalRoles?.map(role => role.scope) ?? []]
    .flatMap(scope => typeof scope?.provenance?.specification.period === "string" ? [scope.provenance.specification.period] : []);
}

export function conversationTurnTool(context: ConversationIntentExternalContext, input = ""): ModelToolDefinition {
  const choices = historyChoices(context.conversationWorkingSet);
  const resumeTexts = [...choices.goals].flatMap(([candidate, id]) => {
    const request = resumableRequest(context.conversationWorkingSet, id, candidate);
    return request ? [request.input] : [];
  });
  const visibleDirectoryIds = context.visibleDirectories.map((directory) => directory.id);
  const catalog = resolverSourceCatalog(context);
  const uploads = uploadChoices(catalog);
  return resolverControl({
    conditionalDelivery: context.conditionalDelivery,
    calendarLookup: hasCalendarLookup(context),
    fixedPeriods: [...new Set([...resolverFixedPeriodChoices([input, ...resumeTexts, ...acceptedHumanLoopUserTexts(context.humanLoopAnswers ?? [])]),
      ...context.conversationWorkingSet?.resolvedIntents?.flatMap(item => inheritedFixedPeriods(item.resolution)) ?? []])],
    choices: { goals: new Set(choices.goals.keys()), results: new Set(choices.results.keys()),
      files: new Set(choices.files.keys()), workspace: new Set(choices.workspace.keys()) },
    visibleDirectoryIds, uploads, currentUploadIds: uploadChoices(catalog.filter(s => s.attachedToThisRun)),
  });
}

export const CONVERSATION_TURN_RESOLUTION_ATTEMPTS = 3;

function parseStructuredUserRequirements(value: unknown, historical = false, diagnostics?: PlanDiagnostic[]): StructuredUserRequirement[] | undefined {
  if (!Array.isArray(value) || value.length > 16) {
    diagnostics?.push(planDiagnostic("requirements", value, "Submit an array of at most 16 requirements. Use [] when none apply."));
    return undefined;
  }
  const ids = new Set<string>();
  const result: StructuredUserRequirement[] = [];
  for (const [index, item] of value.entries()) {
    const row = optionalRecord(item);
    if (typeof row.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(row.id) || row.id.length > 64 || ids.has(row.id)
      || typeof row.statement !== "string" || row.statement.trim().length === 0 || row.statement.length > 500
      || (row.kind !== "scope" && row.kind !== "acceptance" && !(historical && row.kind === "constraint"))
      || (row.basis !== "explicit" && row.basis !== "inferred")) {
      diagnostics?.push({ ...planDiagnostic("requirements[" + index + "]", item,
        "Supply a unique id, scope or acceptance kind, nonempty statement and explicit or inferred basis."), removable: true });
      continue;
    }
    ids.add(row.id);
    result.push({ id: row.id, kind: row.kind, statement: row.statement.trim(), basis: row.basis });
  }
  return result.length === value.length ? result : undefined;
}

function parseMemoryIntentCandidates(
  value: unknown,
  options: { readonly missingAsEmpty: boolean; readonly requireSourceQuote: boolean },
): MemoryIntentCandidate[] | undefined {
  if (value === undefined) return options.missingAsEmpty ? [] : undefined;
  if (!Array.isArray(value) || value.length > 4) return undefined;
  const allowedTargets = new Set(["response", "planner", "execution", "artifact", "human_loop"]);
  const result: MemoryIntentCandidate[] = [];
  for (const item of value) {
    const record = optionalRecord(item);
    const schema = record.schema;
    const kind = record.kind;
    const subtype = typeof record.subtype === "string" ? record.subtype.trim() : "";
    const canonicalKey = typeof record.canonicalKey === "string" ? record.canonicalKey.trim() : "";
    const persistenceIntent = record.persistenceIntent;
    const sensitivity = record.sensitivity;
    const applicationTargets = Array.isArray(record.applicationTargets)
      ? record.applicationTargets.filter((target): target is MemoryIntentCandidate["applicationTargets"][number] => typeof target === "string" && allowedTargets.has(target))
      : [];
    const confidence = record.confidence;
    if (
      schema !== "agentloop.memoryIntentCandidate/v1"
      || (kind !== "preference" && kind !== "fact")
      || subtype.length > 120 || !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u.test(subtype)
      || canonicalKey.length > 120 || !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u.test(canonicalKey)
      || record.value === null || typeof record.value !== "object" || Array.isArray(record.value)
      || (persistenceIntent !== "explicit" && persistenceIntent !== "future_oriented" && persistenceIntent !== "inferred")
      || (sensitivity !== "normal" && sensitivity !== "private" && sensitivity !== "restricted" && sensitivity !== "secret")
      || applicationTargets.length === 0 || applicationTargets.length > 5
      || applicationTargets.length !== new Set(applicationTargets).size
      || typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1
      || (record.contentMarkdown !== undefined && (typeof record.contentMarkdown !== "string" || record.contentMarkdown.length > 500))
      || (record.applicability !== undefined && !isMemoryApplicability(record.applicability))
      || [record.validFrom, record.expiresAt].some(value => value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0))
      || (typeof record.validFrom === "number" && typeof record.expiresAt === "number" && record.expiresAt <= record.validFrom)
      || (options.requireSourceQuote && record.sourceQuote === undefined)
      || (record.sourceQuote !== undefined && (typeof record.sourceQuote !== "string" || record.sourceQuote.trim().length === 0 || record.sourceQuote.length > 1_000))
    ) return undefined;
    result.push({
      schema: "agentloop.memoryIntentCandidate/v1",
      kind: kind as MemoryIntentCandidate["kind"],
      subtype,
      canonicalKey,
      value: record.value as Readonly<Record<string, unknown>>,
      ...(typeof record.contentMarkdown === "string" ? { contentMarkdown: record.contentMarkdown } : {}),
      ...(typeof record.sourceQuote === "string" ? { sourceQuote: record.sourceQuote } : {}),
      ...(record.applicability === undefined ? {} : { applicability: record.applicability as MemoryIntentCandidate["applicability"] }),
      ...(typeof record.validFrom === "number" ? { validFrom: record.validFrom } : {}),
      ...(typeof record.expiresAt === "number" ? { expiresAt: record.expiresAt } : {}),
      persistenceIntent,
      sensitivity,
      applicationTargets,
      confidence,
    });
  }
  return result;
}

/**
 * Goal lineage and work-product ownership are independent. A failed Run can
 * remain the continuation target while its accepted input is inherited from a
 * different completed Run.
 */
function inheritedResultForRun(
  runId: string,
  workset: ConversationWorkingSet | undefined,
): RuntimeResultRef | undefined {
  const intents = new Map((workset?.resolvedIntents ?? []).map((item) => [item.runId, item.resolution]));
  const seen = new Set<string>();
  let currentRunId: string | undefined = runId;
  while (currentRunId !== undefined && !seen.has(currentRunId)) {
    seen.add(currentRunId);
    const intent = intents.get(currentRunId);
    if (intent?.relation === "new_goal" || intent?.scopeChanges?.length || selectedTurnResults(intent).length > 1) return;
    const ref = selectedTurnResults(intent)[0];
    if (ref) return workset?.resultCards?.some(card => card.result.resultId === ref.resultId) ? ref : undefined;
    currentRunId = intent?.targetRunId;
  }
  return undefined;
}

/** Compare only delivery semantics. A changed output starts a refinement
 * before deciding which obligations can carry over from the old goal. */
function deliveryChanged(prior: ConversationTaskIntent, current: ConversationTaskIntent) {
  const shape = (intent: ConversationTaskIntent) => intent.deliverables.map(item =>
    [item.action, item.kind, item.format, item.surface, item.expectedArtifactCount, item.ifMatches]);
  return JSON.stringify(shape(prior)) !== JSON.stringify(shape(current));
}

/** Follow only formal Result input/producer edges in the authorized working set. */
function boundResultTemporalLineage(result: RuntimeResultRef | undefined, workset: ConversationWorkingSet | undefined) {
  const card = workset?.resultCards?.find(card => card.result.resultId === result?.resultId);
  if (card === undefined) return undefined;
  if (card.temporalContext !== undefined) return {
    temporalRoles: card.temporalContext.temporalRoles, temporalScope: card.temporalContext.temporalScope, recurringTime: card.temporalContext.recurringTime,
    pendingTemporalRequirements: card.temporalContext.pendingTemporalRequirements,
    inheritance: { resultId: card.result.resultId, producerRunId: card.producer.runId, sourceRunId: card.producer.runId, viaRunIds: [card.producer.runId] },
  };
  const seen = new Set<string>();
  let runId: string | undefined = card.producer.runId;
  while (runId !== undefined && !seen.has(runId)) {
    seen.add(runId);
    const history = workset?.resolvedIntents?.find(item => item.runId === runId);
    const prior = history?.resolution;
    if (prior === undefined) return undefined;
    const originalTime = history?.initialTemporalInterpretation ?? prior;
    if (originalTime.temporalRoles?.length || originalTime.temporalScope !== undefined || originalTime.recurringTime !== undefined || originalTime.pendingTemporalRequirements?.length) return {
      temporalRoles: originalTime.temporalRoles, temporalScope: originalTime.temporalScope, recurringTime: originalTime.recurringTime, pendingTemporalRequirements: originalTime.pendingTemporalRequirements,
      inheritance: { resultId: card.result.resultId, producerRunId: card.producer.runId, sourceRunId: runId, viaRunIds: [...seen] },
    };
    if (selectedTurnResults(prior).length !== 1) return undefined;
    runId = workset?.resultCards?.find(item => item.result.resultId === selectedTurnResults(prior)[0].resultId)?.producer.runId;
  }
  return undefined;
}

/** The validated semantic frame owns artifact edits, including elliptical turns. */
function strongerConversationEvidenceDemand(
  left: ConversationTurnResolution["evidenceDemand"],
  right: ConversationTurnResolution["evidenceDemand"],
): ConversationTurnResolution["evidenceDemand"] {
  const rank: Record<ConversationTurnResolution["evidenceDemand"], number> = {
    none: 0,
    lookup_lite: 1,
    source_grounded: 2,
    strict_user_source: 3,
  };
  return rank[right] > rank[left] ? right : left;
}

export function parseConversationTurnResolution(
  response: ModelResponse,
  context: ConversationIntentExternalContext,
  input: string,
  editingDraft = false,
): { valid: true; resolution: ConversationTurnResolution; workspaceIds?: ReturnType<typeof bindHistory>['workspaceIds'] } | { valid: false; feedback: string; bindingFailure?: boolean; fieldDiagnostics?: readonly PlanDiagnostic[]; reviewCandidate?: unknown } {
  const calls = response.toolCalls.filter((call) => call.name === CONVERSATION_TURN_TOOL_NAME);
  if (response.toolCalls.length !== 1 || calls.length !== 1 || response.finishReason === "length" || response.finishReason === "error") {
    return { valid: false, feedback: "Submit one complete control from the current schema. Check its allowed fields and candidate IDs." };
  }
  return bindConversationChoice(optionalRecord(calls[0].arguments), context, input, editingDraft);
}

export function bindConversationChoice(submitted: Record<string, unknown>, context: ConversationIntentExternalContext,
  input: string, editingDraft: boolean, purpose: "conversation" | "first_decision" = "conversation",
): ReturnType<typeof parseConversationTurnResolution> {
  const checked = checkConversationChoice(submitted, context, input, editingDraft, purpose);
  if (checked.valid || checked.reviewCandidate !== undefined || !checked.fieldDiagnostics?.length
      || !checked.fieldDiagnostics.every(issue => issue.code === UNGROUNDED_METHOD)) return checked;

  // A name absent from every applicable instruction cannot be a mandate.
  // Only this single, unambiguous edit is derived. Rebind the entire proposal
  // once, including any mode or delivery that depended on the rejected claim.
  const methods = submitted.requiredCapabilityReferences;
  if (!Array.isArray(methods)) return checked;
  const removed = new Set(checked.fieldDiagnostics.map(issue => issue.pointer));
  const retained = methods.filter((_, index) => !removed.has("/requiredCapabilityReferences/" + index));
  const candidate = { ...submitted, requiredCapabilityReferences: retained };
  const rebound = checkConversationChoice(candidate, context, input, editingDraft, purpose);
  if (!rebound.valid) return { ...rebound, reviewCandidate: rebound.reviewCandidate ?? candidate };
  return { ...rebound, resolution: { ...rebound.resolution, source: "model_guarded" } };
}

function checkConversationChoice(submitted: Record<string, unknown>, context: ConversationIntentExternalContext,
  input: string, editingDraft: boolean, purpose: "conversation" | "first_decision",
): ReturnType<typeof parseConversationTurnResolution> {
  let reviewCandidate: unknown;
  const reject = (feedback: string) => ({ valid: false as const, feedback, reviewCandidate });
  const rejectBinding = (feedback: string) => ({ ...reject(feedback), bindingFailure: true });
  const workset = context.conversationWorkingSet;
  const argumentsRecord: Record<string, unknown> = {
    memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [], evidenceStrategy: "none", ...submitted,
  };
  const control = conversationTurnTool(context, input).inputSchema as { properties: Record<string, unknown> };
  const unknown = Object.keys(submitted).filter(key => !Object.hasOwn(control.properties, key)
    && !["targetGoalCandidateId", "temporalScope", "recurringTime", "pendingTemporalRequirements"].includes(key));

  const priorRunIds = conversationTurnTargetRunIds(workset);
  const relation = argumentsRecord.relation === undefined && !priorRunIds.size ? "new_goal" : argumentsRecord.relation;
  const requestedEvidence = parseConversationEvidenceStrategy(argumentsRecord.evidenceStrategy);
  // Independent decisions must survive a malformed sibling. Only commit after
  // the whole candidate passes, including edits made after a checkpoint.
  const groundingDiagnostics: PlanDiagnostic[] = unknown.map(key => ({
    ...planDiagnosticAt([key], submitted[key], "Unknown control fields must be removed. Keep only fields of the current control."), code: "UNKNOWN_CONTROL_FIELD", removable: true,
  }));
  if (!requestedEvidence || requestedEvidence === "bound_visible_sources")
    groundingDiagnostics.push(planDiagnostic("evidenceStrategy", argumentsRecord.evidenceStrategy, "Choose only the additional observation required."));
  const requirements = argumentsRecord.requirements === undefined ? [] : parseStructuredUserRequirements(argumentsRecord.requirements, false, groundingDiagnostics);
  const requiredCapabilityReferences = parseCapabilityReferenceEntries(argumentsRecord.requiredCapabilityReferences);
  const files = optionalRecord(argumentsRecord.taskIntent).fileRequests;
  const mode = argumentsRecord.mode === undefined
    ? purpose === "first_decision" && requiredCapabilityReferences?.length ? "execute" : "reply"
    : argumentsRecord.mode;
  const execution = Array.isArray(files) && files.length || requiredCapabilityReferences?.some(ref => ref.kind === "skill") ? "execute" : mode;
  const catalogNeeds = catalogNeedsContract.optional().safeParse(argumentsRecord.catalogNeeds);
  if (!catalogNeeds.success) for (const issue of catalogNeeds.error.issues) {
    groundingDiagnostics.push(planDiagnostic(["catalogNeeds", ...issue.path].join("."), argumentsRecord.catalogNeeds, issue.message));
  }
  if (requiredCapabilityReferences === undefined || (argumentsRecord.requiredCapabilityReferences as unknown[]).some(entry => {
    const method = optionalRecord(entry);
    return Object.keys(method).some(key => !["kind", "reference", "instructionQuote"].includes(key))
      || method.instructionQuote !== undefined && (typeof method.instructionQuote !== "string" || !method.instructionQuote.trim()
        || method.instructionQuote.length > 500);
  })) {
    groundingDiagnostics.push(planDiagnostic("requiredCapabilityReferences", argumentsRecord.requiredCapabilityReferences,
      "requiredCapabilityReferences must be an array of at most 32 named methods with kind (skill, tool_source or tool) and reference (1–200 characters). Use [] when the user specified no method."));
  }
  const effectiveGoal = typeof argumentsRecord.effectiveGoal === "string"
    ? argumentsRecord.effectiveGoal.trim()
    : "";
  const userTexts = [input, ...acceptedHumanLoopUserTexts(context.humanLoopAnswers ?? [])];
  const priorResolution = (targetRunId?: string) => targetRunId === undefined ? undefined
    : workset?.resolvedIntents?.find(item => item.runId === targetRunId)?.resolution;
  let delivery: ReturnType<typeof resolveTaskIntent>;
  const historyChoice = bindHistory(workset, relation, argumentsRecord.targetGoalCandidateId, argumentsRecord.inputs,
    resolverSourceCatalog(context), context.visibleDirectories.map(dir => dir.id), userTexts, (targetRunId, requestTexts) => {
      const prior = priorResolution(targetRunId);
      const acceptedOffers = (workset?.resultCards ?? []).filter(card =>
        card.producer.runId === targetRunId && card.kind === "run" && !card.summaryTruncated).map(card => card.summary);
      delivery = resolveTaskIntent(argumentsRecord.taskIntent, execution, effectiveGoal,
        { userTexts: requestTexts, prior: prior?.taskIntent, inheritOmitted: !!prior && execution === "execute" && relation !== "new_goal"
          && workset?.priorRuns?.find(run => run.runId === targetRunId)?.status !== "completed", acceptedOffers, conditionalDelivery: context.conditionalDelivery });
      const declared = delivery.intent?.deliverables.filter(item => item.surface === "workspace_artifact")
        ?? (Array.isArray(files) ? files.map((file, index) => ({ ...file, targetId: file.targetId ?? "output-" + (index + 1) })) : []);
      const fileTargets = declared.flatMap((item, fileIndex) => item.action === "modify" || item.action === "transform"
        ? [{ targetId: item.targetId, fileIndex }] : []);
      return { targets: fileTargets.map(item => item.targetId), fileTargets };
    }, context.submissionRunIds);
  const { intent: taskIntent, diagnostics: outputDiagnostics } = delivery!;
  const edits = taskIntent?.deliverables.some(item => item.action === "modify" || item.action === "transform");
  const { targetRunId, workspaceIds, inputs, goalCandidate, requestTexts, resumedRequest } = historyChoice;
  const resultInputs = selectedTurnResults(historyChoice);
  const { visibleDirectoryIds } = directoryBinding(historyChoice);
  const uploads = selectedUploadIds(historyChoice)!;
  const uploadCoverage = selectedOperations(historyChoice);
  const targetResult = resultInputs.length === 1 ? resultInputs[0] : undefined;
  const comparisonResults = resultInputs.length > 1 ? resultInputs : undefined;
  const usesPriorWork = !!(hasSelectedFile(historyChoice) || workspaceIds.length || resultInputs.length);
  const priorGoal = priorResolution(targetRunId);
  const changedDelivery = execution === "execute" && taskIntent && priorGoal && deliveryChanged(priorGoal.taskIntent, taskIntent);
  // The first binding of a resumed request establishes its original output,
  // including file edits. There is no committed delivery to revise yet.
  const normalizedRelation = relation === "continue_prior" && !resumedRequest
    && (changedDelivery || comparisonResults || taskIntent && conversationTaskMutatesArtifact(taskIntent) && !priorGoal)
    ? "refine_prior" : relation;
  const history = priorMethodAuthority(workset, targetRunId, priorGoal);
  // Project an omitted, disputed inherited choice into the uncommitted
  // draft once. A local removal must not be undone by continuation binding.
  if (!editingDraft && normalizedRelation === "continue_prior" && requiredCapabilityReferences) {
    const omitted = history.disputed.filter(old => !requiredCapabilityReferences.some(item => item.reference === old.reference));
    if (omitted.length) {
      requiredCapabilityReferences.push(...omitted);
      reviewCandidate = { ...submitted, requiredCapabilityReferences };
    }
  }
  // A malformed array needs its own shape repair before its member indices are authoritative.
  if (requiredCapabilityReferences && !groundingDiagnostics.some(issue => issue.pointer === "/requiredCapabilityReferences"))
    groundingDiagnostics.push(...methodGroundingDiagnostics(requiredCapabilityReferences, taskIntent, requestTexts,
      history.retained, argumentsRecord.requiredCapabilityReferences as Record<string, unknown>[], argumentsRecord.taskIntent, history, purpose));
  const { constraints: userConstraints, diagnostics: constraintDiagnostics } = bindUserConstraints(
    argumentsRecord.userConstraints, [...currentUserClauses(userTexts), ...(resumedRequest?.clauses ?? [])],
    priorGoal && goalCandidate ? inheritedConstraintClauses(goalCandidate, priorGoal.userConstraints) : []);
  groundingDiagnostics.push(...constraintDiagnostics);
  const memoryAction = argumentsRecord.memoryAction;
  const memoryIntents = parseMemoryIntentCandidates(argumentsRecord.memoryIntents, {
    missingAsEmpty: false,
    requireSourceQuote: true,
  });
  if (mode !== "reply" && mode !== "execute")
    groundingDiagnostics.push(planDiagnostic("mode", mode, "mode must be reply or execute."));
  if (!isConversationTurnRelation(normalizedRelation))
    groundingDiagnostics.push(planDiagnostic("relation", relation, "Select a relation from the current schema."));
  if (!effectiveGoal || effectiveGoal.length > 2_000)
    groundingDiagnostics.push(planDiagnostic("effectiveGoal", submitted.effectiveGoal, "effectiveGoal must be a non-empty string no longer than 2000 characters."));
  let scopeChanges = argumentsRecord.scopeChanges === undefined ? undefined : parseConversationScopeChanges(argumentsRecord.scopeChanges, userTexts);
  if (argumentsRecord.scopeChanges !== undefined && scopeChanges === undefined)
    groundingDiagnostics.push(planDiagnostic("scopeChanges", argumentsRecord.scopeChanges,
      "Use at most four unique dimensions. Subject, definition and refresh changes require a verbatim user quote. Temporal changes use timeRequirements."));
  // Check independent time shapes now. Target membership can only be checked
  // against a successfully bound inventory, including after a local correction.
  const timeTargets = taskIntent?.deliverables.filter(target => target.surface === "workspace_artifact").map(target => target.targetId);
  const timeDecision = parseResolverTimeRequirements(argumentsRecord.timeRequirements, context.runtimeClock,
    timeTargets ?? null, hasCalendarLookup(context), [...new Set([...resolverFixedPeriodChoices(requestTexts), ...inheritedFixedPeriods(priorGoal)])]);
  const timeDiagnostics: PlanDiagnostic[] = [...timeDecision.diagnostics];
  for (const field of ["temporalScope", "recurringTime", "pendingTemporalRequirements"]) {
    if (Object.hasOwn(argumentsRecord, field)) timeDiagnostics.push(planDiagnostic(field, argumentsRecord[field],
      "retired resolver input: remove this field and submit only timeRequirements; Runtime compiles and inherits the selected time condition"));
  }
  if (edits && resultInputs.length && !historyChoice.originalAvailable) {
    for (const [i, file] of (Array.isArray(files) ? files : []).entries()) {
      if (file?.action === "modify" || file?.action === "transform")
        groundingDiagnostics.push(planDiagnostic("taskIntent.fileRequests[" + i + "].action", file.action,
          "No original is available. Use create only when the request is for a new file from supplied content."));
    }
  }
  if (memoryAction !== "none" && memoryAction !== "commit") groundingDiagnostics.push(
    planDiagnostic("memoryAction", memoryAction, "memoryAction must be none or commit."));
  // Memory and delivery shapes are independent. Diagnose them in the same
  // draft so a repaired delivery does not expose a prose-only memory failure
  // that discards the candidate and restarts the opening decision.
  if (memoryIntents === undefined) groundingDiagnostics.push(planDiagnostic("memoryIntents", argumentsRecord.memoryIntents,
    "memoryIntents must be an array of at most 4 structured preference/fact proposals; use [] when none applies."));
  else if ((memoryAction === "none" && memoryIntents.length !== 0) || (memoryAction === "commit" && memoryIntents.length === 0)) {
    const expected = memoryAction === "none" ? "memoryAction=none requires memoryIntents=[]."
      : "memoryAction=commit requires at least one structured memoryIntents candidate.";
    for (const field of ["memoryAction", "memoryIntents"]) groundingDiagnostics.push(planDiagnostic(field, argumentsRecord[field], expected));
  }
  // When neither the assumed original nor any independent creation is
  // grounded, the inheritance premise itself is in dispute. An input-only
  // repair would force the model to choose an unrelated historical file.
  const missingOriginal = historyChoice.diagnostics.some(d => d.code === "FILE_SOURCE_REQUIRED");
  const unboundOutputSources = outputDiagnostics.filter(d => d.code === "INVALID_OUTPUT_SOURCE");
  if (missingOriginal && normalizedRelation !== "new_goal" && unboundOutputSources.length && taskIntent
      && taskIntent.deliverables.every((item, i) => item.action === "modify" || item.action === "transform"
        || unboundOutputSources.some(d => Number(d.pointer.split("/")[3]) === i))) {
    const related = ["relation", "effectiveGoal", "taskIntent", "inputs",
      ...["targetGoalCandidateId", "userConstraints", "requirements"].filter(key => Object.hasOwn(submitted, key))];
    const expected = "Reconsider which goal applies. Bind originals for retained edits or correct the mistaken inheritance and its dependent outputs.";
    const conflicts = related.map(key => ({ ...planDiagnostic(key, submitted[key], expected), code: "DISPUTED_GOAL" }));
    const other = [...outputDiagnostics, ...groundingDiagnostics, ...timeDiagnostics, ...historyChoice.diagnostics]
      .filter(d => !related.some(key => d.pointer === "/" + key || d.pointer.startsWith("/" + key + "/")));
    return { ...reject(expected), fieldDiagnostics: [...conflicts, ...other], bindingFailure: true };
  }
  const issues = [...outputDiagnostics, ...groundingDiagnostics, ...timeDiagnostics, ...historyChoice.diagnostics];
  if (!taskIntent || !requiredCapabilityReferences || memoryIntents === undefined || issues.length
      || !requirements || !requestedEvidence || requestedEvidence === "bound_visible_sources" || !isConversationTurnRelation(normalizedRelation)) {
    return { ...reject(issues.map(d => d.expected).join("\n")), fieldDiagnostics: issues,
      bindingFailure: historyChoice.diagnostics.some(isHistoryDiagnostic) };
  }
  if (normalizedRelation !== "new_goal" && (!targetRunId || !priorRunIds.has(targetRunId)))
    return rejectBinding("Select a prior goal or discover the missing history.");
  if (scopeChanges?.length && normalizedRelation === "continue_prior") {
    const expected = "Changed scope requires refine_prior or correct_prior.";
    return { ...reject(expected), fieldDiagnostics: [planDiagnostic("relation", relation, expected),
      planDiagnostic("scopeChanges", argumentsRecord.scopeChanges, "Keep only changes requested by the user.")] };
  }
  const fresh = !!scopeChanges?.length || requestedEvidence !== "none";
  if (scopeChanges?.length && resultInputs.length && requestedEvidence === "none")
    return { ...reject("An old observation cannot establish the changed scope."), fieldDiagnostics: [
      planDiagnostic("scopeChanges", argumentsRecord.scopeChanges, "Retain only actual changes to data, definitions or time scope requested by the user. Remove a mistaken change; questioning a prior answer alone does not refresh its data."),
      planDiagnostic("inputs", submitted.inputs, "Select only materials needed for this request. Prior observations cannot establish genuinely changed data."),
      planDiagnostic("evidenceStrategy", requestedEvidence, "Choose additional observation only if a genuine scope change remains.")] };
  const lineageRunId = !usesPriorWork && !fresh && normalizedRelation !== "new_goal" ? targetRunId : undefined;
  const inheritedResult = targetResult ?? (lineageRunId ? inheritedResultForRun(lineageRunId, workset) : undefined);
  const producedResults = lineageRunId && !inheritedResult
    ? workset?.resultCards?.filter(item => item.producer.runId === lineageRunId) ?? [] : [];
  let lineage = fresh && resultInputs.length ? undefined : boundResultTemporalLineage(inheritedResult ?? (producedResults.length === 1 ? producedResults[0]!.result : undefined), workset);
  // Interpret once in Resolver. Compare compiled intervals only when deciding
  // whether an existing observation still supplies the requested scope.
  const preparedTime = prepareResolverTimeRequirements(timeDecision.requirements);
  const previousRoles = lineage?.temporalRoles ?? priorGoal?.temporalRoles;
  const removedRoles = scopeChanges?.find(change => change.dimension === "temporal")?.removedRoles ?? [];
  if (removedRoles.some(role => !previousRoles?.some(prior => prior.role === role))) {
    const expected = "Only a role of the selected prior goal can be removed by a temporal correction.";
    return { ...reject(expected), fieldDiagnostics: [planDiagnostic("scopeChanges", argumentsRecord.scopeChanges, expected)] };
  }
  const temporalRoles = mergeTemporalRoles(previousRoles, preparedTime.temporalRoles, removedRoles);
  if (temporalRoles.length > 8) timeDiagnostics.push(resolverCapacity("timeRequirements", argumentsRecord.timeRequirements,
    "At most eight active role conditions are supported"));
  const sameScope = (left: ResolvedTemporalScope | undefined, right: ResolvedTemporalScope) =>
    left?.startInclusive === right.startInclusive && left.endExclusive === right.endExclusive
      && left.timeZone === right.timeZone && sameTimeTargets(left.targetIds, right.targetIds);
  const submittedScope = preparedTime.temporalScope;
  const submittedPending = preparedTime.pendingTemporalRequirements;
  const submittedRecurrence = preparedTime.recurringTime;
  // Compare each selected source independently. Peer order confers no common period.
  const changesObservation = (scope: ResolvedTemporalScope | undefined, roles: typeof previousRoles) =>
    submittedScope !== undefined && !sameScope(scope, submittedScope)
      || submittedPending.length > 0 || submittedRecurrence !== undefined
      || preparedTime.temporalRoles.some(item => !roles?.some(prior =>
        prior.role === item.role && prior.kind === item.kind && sameTimeTargets(prior.targetIds, item.targetIds)
        && item.scope !== undefined && sameScope(prior.scope, item.scope)));
  const observationChanged = comparisonResults
    ? comparisonResults.some(ref => {
      const source = boundResultTemporalLineage(ref, workset);
      return changesObservation(source?.temporalScope, source?.temporalRoles);
    })
    : (lineage !== undefined || targetResult !== undefined) && changesObservation(lineage?.temporalScope, previousRoles);
  if (observationChanged && !(fresh && resultInputs.length)) {
    const explicitRefinement = targetResult === undefined
      && !usesPriorWork
      && (normalizedRelation === "refine_prior" || normalizedRelation === "correct_prior");
    if (explicitRefinement) {
      if (!scopeChanges?.some(change => change.dimension === "temporal")) scopeChanges = [...scopeChanges ?? [], { dimension: "temporal" }];
      lineage = undefined;
    } else {
      const expected = "The selected observation does not cover the requested time. Keep the time conditions and select applicable inputs or fresh evidence.";
      return { ...rejectBinding(expected), fieldDiagnostics: [
        { ...planDiagnostic("inputs", submitted.inputs, expected), code: "HISTORY_SELECTION" },
        planDiagnostic("evidenceStrategy", requestedEvidence, "Select fresh observation for uncovered conditions."),
        planDiagnostic("relation", relation, "Changing the observation period requires refinement or correction."),
      ] };
    }
  }
  // A refresh can retain a directly requested fixed period. It cannot
  // inherit the period of a superseded Result or a different deliverable.
  const priorPeriod = priorGoal?.temporalScopeInheritance || selectedTurnResults(priorGoal).length ? undefined : priorGoal?.temporalScope;
  const changesRoleOnly = !submittedScope && !submittedPending.length && !submittedRecurrence
    && (preparedTime.temporalRoles.length > 0 || removedRoles.length > 0);
  const retainedPeriod = !targetResult && !comparisonResults && !lineage && priorPeriod && !priorPeriod.adoption
    && !priorPeriod.targetIds?.length && !submittedPending.length
    && (changesRoleOnly || priorPeriod.basis === "user_explicit" && !scopeChanges?.some(change => change.dimension === "temporal")) ? priorPeriod : undefined;
  const continued = normalizedRelation === "continue_prior" && !scopeChanges?.length ? priorGoal : undefined;
  const inheritedTime = targetResult || comparisonResults || fresh ? undefined : continued;
  const temporalScope = lineage?.temporalScope ?? submittedScope ?? retainedPeriod ?? inheritedTime?.temporalScope;
  const pendingTemporalRequirements = temporalScope ? [] : submittedPending.length ? submittedPending
    : lineage?.pendingTemporalRequirements ?? inheritedTime?.pendingTemporalRequirements;
  const recurringTime = submittedRecurrence ?? lineage?.recurringTime ?? inheritedTime?.recurringTime
    ?? (changesRoleOnly && !targetResult && !comparisonResults ? priorGoal?.recurringTime : undefined);

  if (timeDiagnostics.length) return { ...reject(timeDiagnostics.map(d => d.expected).join("\n")), fieldDiagnostics: timeDiagnostics };
  const finalMode = uploadCoverage.some(item => item.kind === "aggregate" || item.kind === "grouped_aggregate") ? "execute" : execution;
  const binding: ConversationSourceBinding = { mode: visibleDirectoryIds.length ? "primary_data" : "none", visibleDirectoryIds };
  const reuseOnly = usesPriorWork && !uploads.length && !visibleDirectoryIds.length && !fresh;
  const demand = uploads.length || visibleDirectoryIds.length || scopeChanges?.some(c => c.dimension === "refresh")
    ? strongerConversationEvidenceDemand(requestedEvidence, "source_grounded") : requestedEvidence;
  const evidenceDemand = continued && !usesPriorWork ? strongerConversationEvidenceDemand(continued.evidenceDemand, demand) : demand;
  return { valid: true, workspaceIds, resolution: {
    schema: "agentloop.conversationTurnResolution/v3",
    inputs,
    mode: finalMode === "execute" ? "execute" : "reply",
    relation: normalizedRelation,
    ...(targetRunId && { targetRunId }),
    effectiveGoal,
    requirements,
    // The validated coverage can require execution even for a chat answer.
    // Persist the same decision in the canonical intent and the turn event.
    taskIntent: { ...taskIntent, requiresExecution: finalMode === "execute" },
    ...(catalogNeeds.success && catalogNeeds.data !== undefined ? { catalogNeeds: catalogNeeds.data } : {}),
    evidenceStrategy: conversationEvidenceStrategyForDemand(evidenceDemand, binding),
    evidenceDemand,
    userConstraints,
    ...(temporalRoles.length ? { temporalRoles } : {}),
    memoryAction: memoryAction as "none" | "commit",
    memoryIntents,
    ...(temporalScope === undefined ? {} : { temporalScope }),
    ...(pendingTemporalRequirements === undefined ? {} : { pendingTemporalRequirements }),
    ...(lineage === undefined ? {} : { temporalScopeInheritance: lineage.inheritance }),
    ...(scopeChanges === undefined ? {} : { scopeChanges }),
    ...(recurringTime === undefined ? {} : { recurringTime }),
    // Consuming a published result does not renew its acquisition methods.
    // Any method expressly selected for the current work remains mandatory.
    requiredCapabilityReferences: uniqueCapabilityReferences(continued ? [
      ...history.retained.filter(ref => !(targetResult || comparisonResults) || ref.kind === "skill" || !reuseOnly),
      ...requiredCapabilityReferences,
    ] : requiredCapabilityReferences),
    source: usesPriorWork || normalizedRelation !== relation ? "model_guarded" : "model",
  } };
}

export function conversationTurnResolutionFromEvents(
  events: readonly RuntimeEvent[],
): ConversationTurnResolution | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== "conversation.turn.resolved") continue;
    const data = optionalRecord(event.data);
    const mode = data.mode;
    const relation = data.relation;
    const evidenceDemand = data.evidenceDemand;
    const evidenceStrategy = parseConversationEvidenceStrategy(data.evidenceStrategy);
    const source = data.source;
    const effectiveGoal = typeof data.effectiveGoal === "string" ? data.effectiveGoal.trim() : "";
    const taskIntent = parseConversationTaskIntent(data.taskIntent);
    const targetRunId = typeof data.targetRunId === "string" ? data.targetRunId.trim() : undefined;
    const catalogNeeds = catalogNeedsContract.optional().safeParse(data.catalogNeeds);
    if (!catalogNeeds.success) return undefined;
    const inputs = parseTurnInputs(data.inputs, taskIntent);
    if (!inputs) return;
    const sourceBinding = directoryBinding({ inputs });
    const userConstraints = stringArrayField(data.userConstraints).map((item) => item.trim());
    const memoryIntents = parseMemoryIntentCandidates(data.memoryIntents, {
      missingAsEmpty: true,
      requireSourceQuote: false,
    });
    const memoryAction = data.memoryAction === undefined
      ? (memoryIntents !== undefined && memoryIntents.length > 0 ? "commit" : "none")
      : data.memoryAction;
    const scopeChanges = data.scopeChanges === undefined ? undefined : parseConversationScopeChanges(data.scopeChanges);
    if (data.scopeChanges !== undefined && scopeChanges === undefined) return undefined;
    const temporalScopeInheritance = data.temporalScopeInheritance === undefined ? undefined : parseTemporalInheritance(data.temporalScopeInheritance);
    if (data.temporalScopeInheritance !== undefined && temporalScopeInheritance === undefined) return undefined;
    const temporalScope = parseResolvedTemporalScope(data.temporalScope);
    if (data.temporalScope !== undefined && temporalScope === undefined) return undefined;
    const temporalRoles = parseTemporalRoles(data.temporalRoles);
    if (data.temporalRoles !== undefined && !temporalRoles) return undefined;
    const pendingTemporalRequirements = data.pendingTemporalRequirements === undefined ? undefined : parsePendingTemporalRequirements(data.pendingTemporalRequirements);
    if (data.pendingTemporalRequirements !== undefined && pendingTemporalRequirements === undefined) return undefined;
    const decisionObligations = data.decisionObligations === undefined ? undefined : parseDeferredDecisionObligations(data.decisionObligations);
    if (data.decisionObligations !== undefined && decisionObligations === undefined) return undefined;
    const recurringTime = data.recurringTime === undefined ? undefined : parseRecurringTimeCondition(data.recurringTime);
    if (data.recurringTime !== undefined && recurringTime === undefined) return undefined;
    const requiredCapabilityReferences = parseRequiredCapabilityReferences(data.requiredCapabilityReferences);
    if (requiredCapabilityReferences === undefined) return undefined;
    if (data.schema !== "agentloop.conversationTurnResolution/v3") return undefined;
    if (!isConversationTurnMode(mode) || !isConversationTurnRelation(relation)) return undefined;
    if (!isConversationEvidenceDemand(evidenceDemand) || evidenceStrategy === undefined || sourceBinding === undefined || !isConversationTurnResolutionSource(source)) return undefined;
    if (effectiveGoal.length === 0 || effectiveGoal.length > 2_000) return undefined;
    if (taskIntent === undefined || taskIntent.requiresExecution !== (mode === "execute")) return undefined;
    if (
      taskIntent !== undefined
      && mode === "clarify"
      && inputs.length
    ) return undefined;
    if (
      !Array.isArray(data.userConstraints)
      || userConstraints.length !== data.userConstraints.length
    ) return undefined;
    if (memoryIntents === undefined) return undefined;
    if (memoryAction !== "none" && memoryAction !== "commit") return undefined;
    if (memoryAction === "none" && memoryIntents.length !== 0) return undefined;
    if (memoryAction === "commit" && memoryIntents.length === 0) return undefined;
    if (sourceBinding.mode === "primary_data" ? !sourceBinding.visibleDirectoryIds.length || !["bound_visible_sources", "strict_user_source"].includes(evidenceStrategy) : !!sourceBinding.visibleDirectoryIds.length || evidenceStrategy === "bound_visible_sources") return undefined;
    if (conversationEvidenceDemandForStrategy(evidenceStrategy) !== evidenceDemand) return undefined;
    if (mode === "clarify" && (evidenceDemand !== "none" || sourceBinding.mode !== "none")) return undefined;
    if (relation !== "new_goal" && (targetRunId === undefined || targetRunId.length === 0)) return undefined;
    return {
      schema: "agentloop.conversationTurnResolution/v3",
      mode,
      relation,
      inputs,
      ...(targetRunId && { targetRunId }),
      ...(Array.isArray(data.requirements) && { requirements: parseStructuredUserRequirements(data.requirements, true) }),
      effectiveGoal,
      taskIntent,
      ...(catalogNeeds.data === undefined ? {} : { catalogNeeds: catalogNeeds.data }),
      evidenceStrategy,
      evidenceDemand,
      userConstraints,
      memoryAction,
      memoryIntents,
      ...(temporalScope === undefined ? {} : { temporalScope }),
      ...(pendingTemporalRequirements === undefined ? {} : { pendingTemporalRequirements }),
      ...(temporalRoles?.length ? { temporalRoles } : {}),
      ...(decisionObligations === undefined ? {} : { decisionObligations }),
      ...(temporalScopeInheritance === undefined ? {} : { temporalScopeInheritance }),
      ...(scopeChanges === undefined ? {} : { scopeChanges }),
      ...(recurringTime === undefined ? {} : { recurringTime }),
      requiredCapabilityReferences,
      source,
    };
  }
  return undefined;
}

function parseConversationScopeChanges(value: unknown, input?: string | readonly string[]): ConversationTurnResolution["scopeChanges"] {
  if (!Array.isArray(value) || value.length > 4) return undefined;
  const result: NonNullable<ConversationTurnResolution["scopeChanges"]>[number][] = [];
  for (const item of value) {
    const change = optionalRecord(item);
    if (!["temporal", "subject", "definition", "refresh"].includes(String(change.dimension))
      || change.dimension === "temporal" && input !== undefined && change.sourceQuote !== undefined
      || (change.dimension !== "temporal" || change.sourceQuote !== undefined) && (typeof change.sourceQuote !== "string"
        || !change.sourceQuote.trim() || change.sourceQuote.length > 500
        || input !== undefined && !(typeof input === "string" ? [input] : input).some(text => text.includes(change.sourceQuote as string)))
      || change.removedRoles !== undefined && (change.dimension !== "temporal" || !Array.isArray(change.removedRoles)
        || change.removedRoles.length > 8 || new Set(change.removedRoles).size !== change.removedRoles.length
        || change.removedRoles.some(role => typeof role !== "string" || !role.trim() || role.length > 240))
      || Object.keys(change).some(key => key !== "dimension" && key !== "sourceQuote" && key !== "removedRoles") || result.some(item => item.dimension === change.dimension)) return undefined;
    result.push(change as unknown as typeof result[number]);
  }
  return result;
}

function parseTemporalInheritance(value: unknown): ConversationTurnResolution["temporalScopeInheritance"] {
  const row = optionalRecord(value);
  if (typeof row.resultId !== "string" || typeof row.producerRunId !== "string" || typeof row.sourceRunId !== "string"
    || !Array.isArray(row.viaRunIds) || !row.viaRunIds.every(id => typeof id === "string")) return undefined;
  return row as unknown as ConversationTurnResolution["temporalScopeInheritance"];
}

function parseTurnInputs(value: unknown, task: ConversationTaskIntent | undefined): TurnInput[] | undefined {
  if (!Array.isArray(value)) return;
  const inputs: TurnInput[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const { kind, quote, editTargets, id, sha256, payloadSha256, scopes } = item;
    const only = (...keys: string[]) => Object.keys(item).every(key => key === "kind" || key === "quote" || keys.includes(key));
    if (quote !== undefined && (typeof quote !== "string" || !quote.trim() || quote.length > 500)) return;
    if (editTargets !== undefined && (!Array.isArray(editTargets) || !editTargets.length ||
        new Set(editTargets).size !== editTargets.length ||
        editTargets.some(id => !task?.deliverables.some(d => d.targetId === id && (d.action === "modify" || d.action === "transform"))))) return;
    const use = { ...(quote && { quote }), ...(editTargets && { editTargets }) };
    const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
    if (kind === "result") {
      const result = parseRuntimeResultRef(item.result);
      if (!only("result", "payloadSha256") || !result || payloadSha256 !== undefined && !hash(payloadSha256)) return;
      inputs.push({ kind, result, ...(payloadSha256 && { payloadSha256 }), ...use });
    } else if (kind === "prior_artifact") {
      const target = conversationArtifactReference(item);
      if (!only("runId", "path", "directoryVersion", "sha256", "editTargets") || !target || target.directoryVersion && sha256) return;
      inputs.push({ kind, ...target, ...use });
    } else if (kind === "workspace_file") {
      if (!only("path", "sha256", "bytes", "editTargets") || typeof item.path !== "string" || !validHistoryPath(item.path)
          || !hash(sha256) || !Number.isSafeInteger(item.bytes) || item.bytes < 0) return;
      inputs.push({ kind, path: item.path, sha256, bytes: item.bytes, ...use });
    } else if (kind === "visible_directory") {
      if (!only("id", "editTargets") || typeof id !== "string" || !/^visible_dir_[1-9][0-9]*$/.test(id)) return;
      inputs.push({ kind, id, ...use });
    } else if (kind === "upload") {
      if (!only("id", "editTargets", "scopes", "sha256") || typeof id !== "string" || !id.trim() || sha256 !== undefined && !hash(sha256)) return;
      if (scopes !== undefined && (!resolveUploadCoverage(scopes, [id]) || scopes.some(s => "sourceId" in s))) return;
      inputs.push({ kind, id, ...(sha256 && { sha256 }), ...(scopes && { scopes }), ...use });
    } else return;
    const identity = JSON.stringify([kind, id, item.runId, item.path, item.directoryVersion, sha256, item.result?.resultId]);
    if (seen.has(identity)) return;
    seen.add(identity);
  }
  return directoryBinding({ inputs }).visibleDirectoryIds.length <= 12 ? inputs : undefined;
}

function conversationArtifactReference(value: unknown): ConversationArtifactReference | undefined {
  const record = optionalRecord(value);
  const runId = typeof record.runId === "string" ? record.runId.trim() : "";
  const path = typeof record.path === "string" ? record.path.trim() : "";
  if (runId.length === 0 || runId.length > 120 || path.length === 0 || path.length > 1_200) return undefined;
  if (isAbsolute(path) || path.split(/[\\\\/]/u).some((segment) => segment === "..")) return undefined;
  if (path.endsWith("/") || record.directoryVersion !== undefined) {
    if (!path.endsWith("/") || typeof record.directoryVersion !== "string" || !/^[a-f0-9]{64}$/.test(record.directoryVersion)) return undefined;
    return { runId, path, directoryVersion: record.directoryVersion };
  }
  if (record.sha256 !== undefined && (typeof record.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(record.sha256))) return undefined;
  return { runId, path, ...(typeof record.sha256 === "string" && { sha256: record.sha256 }) };
}

function isConversationTurnMode(value: unknown): value is ConversationTurnResolution["mode"] {
  return value === "reply" || value === "execute" || value === "clarify";
}

function isConversationTurnResolutionSource(value: unknown): value is ConversationTurnResolution["source"] {
  return value === "model" || value === "model_guarded" || value === "deterministic";
}

function isConversationTurnRelation(value: unknown): value is ConversationTurnRelation {
  return typeof value === "string" && Object.hasOwn(turnRelations, value);
}

function isConversationEvidenceDemand(
  value: unknown,
): value is ConversationTurnResolution["evidenceDemand"] {
  return value === "none"
    || value === "lookup_lite"
    || value === "source_grounded"
    || value === "strict_user_source";
}

export function noConversationSourceBinding(): ConversationSourceBinding {
  return { mode: "none", visibleDirectoryIds: [] };
}

function parseConversationEvidenceStrategy(
  value: unknown,
): ConversationEvidenceStrategy | undefined {
  if (
    value === "none"
    || value === "lookup_lite"
    || value === "source_grounded"
    || value === "strict_user_source"
    || value === "bound_visible_sources"
  ) return value;
  return undefined;
}

function conversationEvidenceDemandForStrategy(
  strategy: ConversationEvidenceStrategy,
): ConversationTurnResolution["evidenceDemand"] {
  return strategy === "bound_visible_sources" ? "source_grounded" : strategy;
}

export function conversationEvidenceStrategyForDemand(
  demand: ConversationTurnResolution["evidenceDemand"],
  sourceBinding: ConversationSourceBinding,
): ConversationEvidenceStrategy {
  return sourceBinding.mode === "primary_data" && demand !== "strict_user_source" ? "bound_visible_sources" : demand;
}

function conversationTurnTargetRunIds(workset: ConversationWorkingSet | undefined): Set<string> {
  return new Set(conversationGoalRunIds(workset));
}

export function conversationTurnPriorInput(workset: ConversationWorkingSet | undefined, runId: string): string | undefined {
  return workset?.priorRuns?.find((run) => run.runId === runId)?.input
    ?? workset?.planCursors.find((cursor) => cursor.runId === runId)?.input;
}

export interface ConversationIntentExternalContext {
  readonly conditionalDelivery?: boolean;
  readonly openingPolicy?: WorkPolicy;
  readonly submissionRunIds: Readonly<Record<string, readonly string[]>>;
  readonly historyDiscovery?: ConversationHistoryDiscovery;
  readonly deferLocalDecisions?: boolean;
  readonly runId?: string;
  readonly humanLoopAnswers?: RuntimeUserAuthorityContext["humanLoopAnswers"];
  readonly runtimeClock: RuntimeClock;
  readonly visibleDirectories: readonly VisibleDirectoryGrant[];
  readonly sources: readonly UploadedSourceSummary[];
  readonly availableSkills?: readonly PrivateSkill[];
  readonly availableTools?: readonly PlanningToolSummary[];
  /** Frozen, redacted metadata scopes available for this Run; never Tool authority. */
  readonly runtimeCapabilitySnapshots?: readonly RuntimeCapabilitySnapshot[];
  readonly conversationWorkingSet?: ConversationWorkingSet;
  readonly priorPreferences?: InteractionMemoryProjection["preferences"];
  readonly priorFacts?: InteractionMemoryProjection["facts"];
  readonly memoryReadState?: MemoryReadState;
}

export function resolverSourceCatalog(context: ConversationIntentExternalContext) {
  const current = context.sources.filter(source =>
    context.runId !== undefined && context.submissionRunIds[source.id]?.includes(context.runId));
  return turnUploadCatalog(context.sources, current.map(source => source.id));
}
