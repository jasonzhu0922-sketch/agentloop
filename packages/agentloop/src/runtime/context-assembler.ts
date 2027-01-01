import { projectMcpTransportAliases, projectToolReceipt } from "./tool-output-protocol.ts";
import { appendDynamicPromptSection, assertPromptSections, renderPromptBlocks, type PromptBlock } from "./prompt-sections.ts";
import { jsonQueryReadState, retainedJsonQueryValues } from "./json-read-state.ts";
import { projectJsonQueryNavigation } from "./json-read-continuation.ts";
import {
  defaultInputSafetyMarginTokens, estimateModelInputTokens, inputBudget, projectEvidenceContext,
  EVIDENCE_CONTEXT_ENCODING_INSTRUCTION, EXECUTION_HISTORY_POLICY, executionHistoryContext, projectExecutionHistory,
  evidenceContextSources, selectSummaryBoundary, selectExecutionCarrier, type ContextCompressionEngine, omitTransferredCalls,
} from "./context-compression/index.ts";
import { projectDecisionEvidence } from "./decision-evidence-projection.ts";
import type { ActiveSkillInstructions, SkillReloadRequirement } from "./skill-activation.ts";
import { committedDecisionRecords } from "./committed-decision-records.ts";
import { deriveDecisionWorkingSet, projectDecisionWorkingSetForPrompt, DECISION_WORKING_SET_INSTRUCTION, ACTION_DECISION_INSTRUCTION, type DecisionWorkingSet } from "./decision-working-set.ts";
import { CURRENT_DECISION_VIEW_INSTRUCTION, type CurrentDecisionView } from "./current-decision-view.ts";
import { createHash } from "node:crypto";
import { AppError } from "../shared/errors.ts";
import { validResultAssessment, type ResultAssessmentDefinition } from "./result-assessment.ts";
import { inspectToolOutput, successfulToolCommit, type ToolReceipt } from "./tool-output-protocol.ts";
import { selectObservationText, successfulObservation, unknownObservation, type RuntimeObservation } from "./observation-identity.ts";
import { projectCommandResult } from "./command-result-projection.ts";
import { ARTIFACT_RECEIPT_SCHEMA, CONTEXT_ARTIFACT_PROJECTION_SCHEMA } from "./artifact-receipt.ts";
import { CONTENT_REFERENCE_READ_INSTRUCTION, CONTENT_REFERENCE_WINDOW_CHARACTERS } from "./content-reference.ts";
import type {
  AgentLoopToolEvidence,
  ModelAdapter,
  ModelInvocation,
  ModelMessage,
  ModelResponse,
  ModelToolDefinition,
  RuntimeContextSnapshot,
  RuntimeEvent,
  RuntimeEventSink,
  RuntimePromptAugmentation,
} from "./contracts.ts";
import { executionToolChoice, type PromptProjectionDecision } from "./step-execution-strategy.ts";
import { completeWithRequestTelemetry } from "./model-streaming.ts";
import { isRuntimeResultId, parseRuntimeResultRef, type RuntimeResultContextEntry, type RuntimeResultRef } from "./runtime-result.ts";
import { decideContextProjection, type ContextProjectionNeed, type ContextProjectionProvision } from "./context-projection.ts";
import { bindContextSources, contextSourceKey, contextValueSource, scopeContextSources } from "./context-presentation.ts";
import { stageContextForSection } from "./stage-context-assembly.ts";
import type { DomainContextProjection } from "./domain-context.ts";

export interface ContextPolicy {
  /** Disable the bounded JSON navigation frontier for controlled comparisons. */
  readonly jsonReadState?: boolean;
  /** Advisory lifecycle projection. Shadow computes bounded decisions only. */
  readonly lifecycleProjection?: "current" | "shadow-v1";
  /** Opt-in capacity admission trial; legacy remains available for controlled comparisons. */
  readonly budgetStrategy?: "legacy" | "headroom-v1";
  /** Controlled baseline comparison. Canonical transcript is always preserved. */
  readonly executionHistoryProjection?: "canonical" | "current";
  readonly outputReserveTokens?: number;
  readonly safetyMarginTokens?: number;
  readonly proactiveCompactionTokens?: number;
  readonly deferProactiveCompactionForArtifactEvidence?: boolean;
  readonly preserveRecentTokens?: number;
  readonly pruneProtectTokens?: number;
  readonly summaryMaxOutputTokens?: number;
  readonly summaryToolResultCharacters?: number;
  readonly largeToolResultProjectionCharacters?: number;
  readonly largeToolResultPreviewCharacters?: number;
}

export interface ContextAssembly {
  readonly messages: readonly ModelMessage[];
  readonly runtimeContext: RuntimeContextSnapshot;
  readonly estimatedInputTokens: number;
  readonly usableInputTokens: number;
  readonly contextEpoch: number;
  readonly contextRevision: number;
  readonly runtimePromptAugmentationIds: readonly string[];
}

interface ResolvedContextPolicy {
  readonly jsonReadState: boolean;
  readonly lifecycleProjection: "current" | "shadow-v1";
  readonly budgetStrategy: "legacy" | "headroom-v1";
  readonly executionHistoryProjection: "canonical" | "current";
  readonly contextWindowTokens: number;
  readonly outputReserveTokens: number;
  readonly safetyMarginTokens: number;
  readonly proactiveCompactionTokens: number;
  readonly deferProactiveCompactionForArtifactEvidence: boolean;
  readonly preserveRecentTokens: number;
  readonly pruneProtectTokens: number;
  readonly summaryMaxOutputTokens: number;
  readonly summaryTargetTokens: number;
  readonly summaryToolResultCharacters: number;
  readonly largeToolResultProjectionCharacters: number;
  readonly largeToolResultPreviewCharacters: number;
}

interface SummaryBudget {
  readonly targetTokens: number;
  readonly maxTokens: number;
}

interface PrunedToolResult {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly originalCharacters: number;
  readonly sha256: string;
  readonly reason: "budget" | "large_tool_result" | "structured_evidence" | "structured_tool_result";
  readonly preview?: string;
  readonly previewCharacters?: number;
  readonly structuredEvidence?: string;
  readonly resultRef?: RuntimeResultRef;
}

interface ContentReferenceWindow {
  readonly toolCallId: string;
  readonly messageIndex: number;
  readonly path: string;
  readonly sha256: string;
  readonly characters: number;
  readonly start: number;
  readonly end: number;
}

interface ContentReferenceCoverage {
  readonly path: string;
  readonly sha256: string;
  readonly characters: number;
  readonly coveredCharacterRanges: readonly Readonly<{ start: number; end: number }>[];
  readonly complete: boolean;
}

const SUMMARY_SYSTEM_PROMPT = [
  "You are a context summarization component inside an agent runtime.",
  "Do not continue the task and do not answer questions from the conversation.",
  "Return only the requested structured summary.",
].join("\n");

const SUMMARY_FORMAT = `Use this exact structure:

## Goal
[The current user goal and admitted step]

## Constraints & Preferences
- [Preserve explicit user and runtime constraints]

## Progress
### Done
- [Completed work and durable outputs]

### In Progress
- [Current work]

### Blocked
- [Current blockers, or none]

## Key Decisions
- **[Decision]**: [Rationale]

## Evidence
- [ToolCall IDs, files, hashes, receipts, and observations needed to continue]

## Next Steps
1. [Concrete next action]

## Critical Context
- [Exact identifiers, paths, error messages, and facts that must survive]

Rules:
- Preserve user constraints, evidence-backed conclusions, unresolved questions, failed attempts, and next actions from the previous summary unless later evidence supersedes them.
- Replace repetitive raw rows and completed write bodies with their existing ToolCall/Result identities, paths, hashes, and coverage. Do not replace exact identifiers with paraphrases or create new identities.
- Distinguish observations, inferences, and unverified claims. Tool success does not establish task completion; an artifact write does not establish acceptance.
- The summary is a navigation and continuity aid, never authority for permissions, Plan state, evidence verification, or completion.
- Update progress instead of duplicating it.
- Never invent success, evidence, files, commands, or completion.
- A Skill body omitted from the transcript is not summarized authority. Only Runtime-protected exact current instructions or a successful reload can supply it.
- Keep exact paths, IDs, hashes, error messages, and user constraints.`;

function summaryInstructions(maxEstimatedTokens: number): string {
  return [
    `The complete replacement summary must be at most ${maxEstimatedTokens} estimated tokens.`,
    "Prefer short bullets. Preserve durable facts, exact identifiers, paths, hashes, errors, constraints, and next actions; omit repetitive raw rows after listing their canonical ToolCall IDs and hashes.",
    SUMMARY_FORMAT,
  ].join("\n\n");
}

const REQUIRED_SUMMARY_HEADINGS = [
  "## Goal",
  "## Constraints & Preferences",
  "## Progress",
  "## Evidence",
  "## Next Steps",
  "## Critical Context",
] as const;

function isStructuredSummary(value: string): boolean {
  const normalized = value.trim();
  return normalized.length > 0 && REQUIRED_SUMMARY_HEADINGS.every((heading) => normalized.includes(heading));
}

export class ContextAssembler {
  private readonly runId: string;
  private readonly systemPrompt: string;
  private readonly systemPromptSections?: import("./contracts.ts").RuntimePromptSections;
  private readonly runtimeContextBase: Omit<RuntimeContextSnapshot, "id" | "supersedesId">;
  private readonly model: ModelAdapter;
  private readonly emit?: RuntimeEventSink;
  private policy: ResolvedContextPolicy;
  private readonly policyInput?: ContextPolicy;
  private growthTokens = 0;
  private summaryReserveTokens = 0;
  private readCapacityTokens = 0;
  private readForecastTokens = 0;
  private readAccounting?: { tools: readonly ModelToolDefinition[]; context: RuntimeContextSnapshot; messages: readonly ModelMessage[] };
  private reclaimingReadWindows = false;
  private capacityReads: ReadonlySet<string> = new Set();
  private readonly decisionEvents?: () => readonly RuntimeEvent[];
  private readonly verifyDomainResultRead?: import("./agent-loop.ts").AgentLoopOptions["verifyDomainResultRead"];
  private readonly currentSkillInstructions?: () => readonly ActiveSkillInstructions[];
  private skillInstructions: readonly ActiveSkillInstructions[] = [];
  private readonly currentSkillReloads?: () => readonly SkillReloadRequirement[];
  private readonly onCompactionCommitted?: (contextEpoch: number) => void | Promise<void>;
  private skillReloads: readonly SkillReloadRequirement[] = [];
  private decisionView?: CurrentDecisionView;
  private workingSet?: DecisionWorkingSet;
  private actionDecisionOffered = false;
  private absorbedToolCallIds = new Set<string>();
  private protectedNativeReads: ReadonlySet<string> = new Set();
  // Retained domain selections may exist only in the original structured
  // payload. A text alias or a generic observation projection cannot prove them.
  private retainedDomainClaims: ReadonlySet<string> = new Set();
  private reconciledToolCallIds = new Set<string>();
  private unsafeEffectToolCallIds = new Set<string>();
  private historicalToolCallIds = new Set<string>();
  private decisionProjectionMs = 0;
  private candidateTargets = new Set<string>();
  private inputScale = 1;

  /** One execution instance and adapter only. Total usage includes cache hits.
   * Never reduce the adapter estimate or compound a previous correction. */
  observeInputUsage(estimate: number, actual?: number): void {
    if (!Number.isSafeInteger(actual) || !actual || actual <= 0 || !Number.isFinite(estimate) || estimate <= 0) return;
    this.inputScale = Math.max(1, actual * this.inputScale / estimate);
  }
  private decisionTransportDiagnostics?: ReturnType<typeof deriveDecisionWorkingSet>["transportDiagnostics"];
  private semanticObservationCount = 0;
  private readonly prunedToolResults = new Map<string, PrunedToolResult>();
  private firstKeptMessageIndex = 0;
  private contextEpoch = 0;
  private compactionAttempt = 0;
  private failedCompaction?: { readonly key: string; readonly error: unknown };
  private contextRevision = 0;
  private runtimeDirective?: string;
  private authoringContext?: string;
  private readonly runtimePromptAugmentations = new Map<string, RuntimePromptAugmentation>();
  private readonly compressionEngine?: ContextCompressionEngine;
  private domainCarrier?: string;
  private directStage = false;
  private domainContextProjection?: DomainContextProjection;
  private domainContextExtensionId?: string;
  private domainContextStatus: "current" | "stale" | "unavailable" = "current";
  private runtimeStepFrame?: string;
  private typedRuntimeStepFrame?: Readonly<Record<string, unknown>>;
  private runtimeStepFrameSources: readonly ContextProjectionNeed[] = [];
  private decisionContextProtocol?: string;
  private promptProjectionPolicy?: PromptProjectionDecision;
  private snapshot?: RuntimeContextSnapshot;
  private previousSnapshotId?: string;
  private summary?: string;
  private resultContextEntries: readonly RuntimeResultContextEntry[] = [];
  private contentReferenceCoverage: readonly ContentReferenceCoverage[] = [];
  private retainedContentReferenceWindowToolCallIds = new Set<string>();
  private lastLargeToolResultProjectionThreshold?: number;
  private lastLargeToolResultPreviewThreshold?: number;
  // A single owned working-set revision. Dynamic Runtime updates and summary
  // budget proposals must not repeatedly parse/hash/share the same evidence.
  private workingSetPromptCache?: {
    readonly source: DecisionWorkingSet | undefined;
    readonly actionDecisionOffered: boolean;
    readonly jsonReadState: boolean;
    readonly serialized: string;
  };

  constructor(options: {
    runId: string;
    systemPrompt: string;
    systemPromptSections?: import("./contracts.ts").RuntimePromptSections;
    runtimeContext: Omit<RuntimeContextSnapshot, "id" | "supersedesId">;
    model: ModelAdapter;
    compressionEngine?: ContextCompressionEngine;
    policy?: ContextPolicy;
    emit?: RuntimeEventSink;
    /** Same-leaf acknowledged events; unavailable for legacy transcript-only callers. */
    decisionEvents?: () => readonly RuntimeEvent[];
    verifyDomainResultRead?: import("./agent-loop.ts").AgentLoopOptions["verifyDomainResultRead"];
    /** Same current identity projection that owns the callable action catalog. */
    currentSkillInstructions?: () => readonly ActiveSkillInstructions[];
    currentSkillReloads?: () => readonly SkillReloadRequirement[];
    /** Runtime-owned progress guards observe accepted compaction without resetting their state. */
    onCompactionCommitted?: (contextEpoch: number) => void | Promise<void>;
  }) {
    this.runId = options.runId;
    this.systemPrompt = options.systemPrompt;
    this.systemPromptSections = options.systemPromptSections;
    this.runtimeContextBase = options.runtimeContext;
    this.model = options.model;
    this.emit = options.emit;
    this.decisionEvents = options.decisionEvents;
    this.verifyDomainResultRead = options.verifyDomainResultRead;
    this.currentSkillInstructions = options.currentSkillInstructions;
    this.currentSkillReloads = options.currentSkillReloads;
    this.onCompactionCommitted = options.onCompactionCommitted;
    this.compressionEngine = options.compressionEngine;
    this.policyInput = options.policy;
    this.policy = resolvePolicy(options.model, options.policy);
  }

  setCurrentDecisionView(view: CurrentDecisionView): void { this.decisionView = view; }

  get currentDecisionView(): CurrentDecisionView | undefined { return this.decisionView; }

  get decisionWorkingSet(): DecisionWorkingSet | undefined { return this.workingSet; }

  decisionBasisDigest(baseDigest: string): string {
    const semantic = this.workingSet?.semanticBasisDigest;
    return semantic === undefined ? baseDigest : createHash("sha256").update(JSON.stringify({ baseDigest, semantic })).digest("hex");
  }

  private currentDomainScope(projection: DomainContextProjection) {
    const identity = this.decisionView?.identity;
    return this.domainContextStatus === "current" && identity?.canonicalState !== undefined
      && projection.scope.runId === this.runId && projection.scope.intentId === identity.canonicalState.intentId
      && projection.scope.canonicalRevision === identity.canonicalState.revision
      && projection.scope.planId === identity.planId && projection.scope.planVersion === identity.planVersion
      && projection.scope.stepId === identity.stepId;
  }

  private async verifiedDomainResults(events: readonly RuntimeEvent[] | undefined) {
    const projection = this.domainContextProjection;
    const verify = this.verifyDomainResultRead;
    const covered = new Set<string>();
    const replacements = new Map<string, { calls: string[]; targets: string[] }>();
    const reasons = new Map<string,string>();
    const declared = new Set<string>();
    const result = { covered, replacements, reasons, declared };
    if (!events || !projection || (!projection.coveredResultSourceIds?.length && !projection.replacedContextSourceIds?.length
      && !projection.needs.length)) return result;
    const current = this.currentDomainScope(projection);
    const { runId, intentId } = projection.scope;
    const selected = new Set(projection.coveredResultSourceIds);
    const replaced = new Set(projection.replacedContextSourceIds);
    const commits = events.filter(event => event.type === "tool.result_committed");
    const completed = new Map(events.filter(event => event.type === "tool.completed")
      .map(event => [event.data.toolCallId, event.data.result]));
    const counts = new Map<string, number>();
    const callCounts = new Map<unknown, number>();
    for (const {data} of commits) {
      callCounts.set(data.toolCallId, (callCounts.get(data.toolCallId) ?? 0) + 1);
      const ref = parseRuntimeResultRef(data.resultRef);
      if (ref) counts.set(ref.resultId, (counts.get(ref.resultId) ?? 0) + 1);
    }
    const proofs = new Map<string, ResultAssessmentDefinition>();
    // A later conflicting binding cannot be hidden by omitting it from a projection.
    // Inspect other producer declarations only when a context replacement is requested.
    const records = commits.flatMap(({data}) => {
      const ref = parseRuntimeResultRef(data.resultRef);
      return ref && typeof data.toolCallId === "string" && typeof data.resultSha256 === "string"
        && data.operationStatus === "succeeded" && data.invocationStatus === "completed"
        ? [{id:data.toolCallId, resultId:ref.resultId, version:data.resultSha256, receipt:data.toolReceipt as ToolReceipt | undefined}] : [];
    });
    let incomplete = false;
    for (const { id, resultId, version, receipt } of records) {
      const all = projection.sources.filter(source => source.sourceId === resultId);
      const entries = all.filter(source => selected.has(source.id) || replaced.has(source.id));
      if (projection.needs.some(need => need.sourceId === resultId)) reasons.set(id,"uncovered_selection");
      if (!entries.length && !replaced.size) continue;
      if (!selected.size) {
        if (entries.length) reasons.set(id, "unbound_use");
        continue;
      }
      if (!current || !verify) {
        if (entries.length) reasons.set(id, "stale_or_unverifiable");
        continue;
      }
      const process = entries.some(source => replaced.has(source.id));
      const body = completed.get(id);
      if (counts.get(resultId) !== 1 || callCounts.get(id) !== 1
        || typeof body !== "string" || digest(body) !== version) { incomplete = true; reasons.set(id,"ambiguous_commit"); continue; }
      try {
        const inspected = inspectToolOutput(body);
        if (inspected.kind === "invalid" || (inspected.kind === "valid" && (receipt?.protocolStatus !== "valid"
          || receipt.invocation.toolCallId !== id || receipt.invocation.status !== "completed"
          || receipt.operation.status !== "succeeded" || receipt.result?.ref.resultId !== resultId
          || receipt.result.sha256 !== version || JSON.stringify(receipt.output) !== JSON.stringify(inspected.output)))) {
          incomplete = true; reasons.set(id,"invalid_receipt"); continue;
        }
        const selections = entries.map(source => source.selection!);
        const proof = await verify({ resultId, version, toolCallId: id, selections,
          ...(receipt?.execution ? { actionId: receipt.execution.actionId } : {}) });
        if (!proof) { incomplete = true; reasons.set(id,"unreadable_result"); continue; }
        if (typeof proof === "object" && validResultAssessment(proof)) {
          proofs.set(id, proof);
          if (proof.kind === "unavailable") incomplete = true;
        } else if (proof !== true || replaced.size) incomplete = true;
        if (typeof proof === "object" && proof.kind === "context" && proof.decisionUses) declared.add(id);
        if (!entries.length) {
          if (declared.has(id) || typeof proof === "object" && proof.kind === "result" && proof.replaces) reasons.set(id,"not_projected");
          continue;
        }
        // Check the WHOLE declared need before collapsing selection IDs to a call.
        if (all.some(source => source.kind !== "result_body" || source.unresolved || source.version !== version
          || source.scope !== JSON.stringify({runId,intentId}) || source.precision !== "provenance" && !selected.has(source.id))
          || entries.some(source => !source.selection?.startsWith("/") || source.precision !== (process ? "provenance" : "exact"))
          || projection.needs.some(need => need.sourceId === resultId)) { reasons.set(id,"uncovered_selection"); continue; }
        if (process) {
          reasons.set(id,"unproven_replacement");
          if (receipt?.protocolStatus === "valid" && receipt.execution && typeof proof === "object"
            && proof.kind === "context" && proof.decisionUses
            && selections.every(pointer => selectObservationText(body,{pointer}) !== undefined)) {
            replacements.set(id,{calls:[],targets:[]});
          }
          continue;
        }
        if (typeof proof === "object" && (!proofs.has(id) || proof.kind === "unavailable"
          || proof.kind === "context" && proof.decisionUses
          || proof.kind === "result" && proof.selections.some(s => s.encoding || !selections.includes(s.pointer)))) {
          reasons.set(id,"producer_selection_missing"); continue;
        }
        const partial = receipt?.output?.content?.completeness === "partial";
        const exact = entries.every(source => {
          const mapped = projection.coveredResultPointers?.[source.id];
          const value = selectObservationText(body,{pointer:source.selection!});
          return (!partial || !!mapped) && value !== undefined
            && value === selectObservationText(projection.content,{pointer:mapped ?? source.selection!});
        });
        if (exact) covered.add(id);
        else reasons.set(id,"selection_mismatch");
      } catch { incomplete = true; reasons.set(id,"unreadable_result"); }
    }
    // Index the producer's immutable references independently of the host
    // projection. A contradiction cannot disappear by hiding a successor.
    const origins = new Map(records.map(record => [record.resultId, record]));
    const byCall = new Map(records.map(record => [record.id, record]));
    const bindings = new Map<string, typeof records>();
    for (const [id, proof] of proofs) {
      if (proof.kind !== "result" || !proof.replaces) continue;
      for (const link of proof.replaces) {
        const origin = origins.get(link.resultId);
        const declaration = origin && proofs.get(origin.id);
        if (!origin || origin.version !== link.version || declaration?.kind !== "context"
          || !declaration.decisionUses?.some(use => use.id === link.useId)) {
          incomplete = true;
          continue;
        }
        const key = JSON.stringify([link.resultId, link.useId]);
        const matches = bindings.get(key) ?? [];
        matches.push(byCall.get(id)!);
        bindings.set(key, matches);
      }
    }
    for (const [id, binding] of replacements) {
      const original = byCall.get(id)!;
      const declaration = proofs.get(id);
      if (incomplete || declaration?.kind !== "context" || !declaration.decisionUses) {
        replacements.delete(id);
        continue;
      }
      for (const use of declaration.decisionUses) {
        const matches = bindings.get(JSON.stringify([original.resultId, use.id])) ?? [];
        const successor = matches[0];
        if (matches.length !== 1 || !covered.has(successor.id)
          || successor.receipt?.protocolStatus !== "valid" || !successor.receipt.execution
          || successor.receipt.output?.content?.completeness !== "complete") {
          reasons.set(id, matches.length > 1 ? "conflicting_replacements"
            : !matches.length ? "unbound_use" : "successor_not_covered");
          break;
        }
        binding.calls.push(successor.id);
        binding.targets.push(use.targetId);
      }
      if (binding.calls.length !== declaration.decisionUses.length) replacements.delete(id);
      else reasons.delete(id);
    }
    return result;
  }

  /** Capacity only. Rebuild the exact native carrier from the committed
   * Result, then independently recheck today's producer and read authority. */
  private async rereadableFrontier(events: readonly RuntimeEvent[], records: ReturnType<typeof committedDecisionRecords>,
    previouslyReleased?: ReadonlySet<string>) {
    const verified = new Map<string, number>();
    const current = this.decisionView?.identity;
    const verify = this.verifyDomainResultRead;
    if (!verify || !current?.canonicalState || current.canonicalState.runId !== this.runId
      || this.domainContextStatus !== "current" || (this.domainContextProjection && !this.currentDomainScope(this.domainContextProjection))
      || !records.checkpoints.some(checkpoint => checkpoint.basis?.presentedRead)) return verified;
    // A repeated call or publication identity cannot be disambiguated by a
    // digest. Index even malformed commits so they cannot disappear on parse.
    const commits = new Map<unknown, number>();
    const publications = new Set<string>();
    const duplicates = new Set<string>();
    events.forEach(({type, data}, index) => {
      if (type !== "tool.result_committed") return;
      commits.set(data.toolCallId, commits.has(data.toolCallId) ? -1 : index);
      const resultId = parseRuntimeResultRef(data.resultRef)?.resultId;
      if (!resultId) return;
      if (publications.has(resultId)) duplicates.add(resultId);
      publications.add(resultId);
    });
    const observations = new Map(records.observations.map(entry => [entry.toolCallId, entry]));
    for (const { basis, position } of records.checkpoints) {
      const shown = basis?.presentedRead;
      if (!basis || !shown || basis.identity.runId !== this.runId || basis.identity.stepId !== current.stepId
        || basis.identity.planId !== current.planId || basis.identity.planVersion !== current.planVersion
        || basis.identity.canonicalState?.stateId !== current.canonicalState.stateId
        || basis.identity.canonicalState?.intentId !== current.canonicalState.intentId
        || basis.identity.canonicalState?.revision !== current.canonicalState.revision) continue;
      const id = shown.toolCallId;
      // A previous projection only limits the candidates. It never proves readability.
      if (previouslyReleased && !previouslyReleased.has(id)) continue;
      const entry = observations.get(id);
      const receipt = entry?.toolReceipt;
      const ref = entry?.resultRef;
      const version = receipt?.result?.sha256;
      const output = receipt?.output;
      if (!entry || position <= entry.position || !ref || !version || !receipt?.execution?.actionId
        || !successfulToolCommit(receipt, id, entry.name, ref.resultId) || receipt.protocolStatus !== "valid"
        || receipt.resultReadDiagnostic || output?.error || output?.operation.status !== "succeeded"
        || output.content?.completeness !== "complete" || output.continuation?.state !== "blocked"
        || !Array.isArray(output.continuation.actions) || output.continuation.actions.length
        || this.domainContextProjection?.needs.some(need => need.sourceId === ref.resultId)
        || this.domainContextProjection?.sources.some(source => source.sourceId === ref.resultId
          && (source.unresolved || source.version !== version || source.precision !== "provenance"
            || source.scope !== JSON.stringify({runId:this.runId,intentId:current.canonicalState?.intentId})))) continue;
      const completed = events[entry.position];
      if (completed.type !== "tool.completed" || parseRuntimeResultRef(completed.data.resultRef)?.resultId !== ref.resultId
        || completed.data.resultReadDiagnostic || JSON.stringify(completed.data.toolReceipt) !== JSON.stringify(receipt)) continue;
      const index = commits.get(id);
      if (index === undefined || index < 0 || index >= entry.position || duplicates.has(ref.resultId)) continue;
      const commit = events[index].data;
      const observation = successfulObservation({ ...entry, ...entry.executionOutcome });
      const body = parseJsonRecord(entry.content);
      const inspected = inspectToolOutput(body);
      if (commit.toolName !== entry.name || JSON.stringify(commit.runtimeObservation) !== JSON.stringify(observation)
        || commit.invocationStatus !== "completed" || commit.operationStatus !== "succeeded" || commit.isError
        || parseRuntimeResultRef(commit.resultRef)?.resultId !== ref.resultId || commit.resultSha256 !== version
        || digest(entry.content) !== version || JSON.stringify(commit.toolReceipt) !== JSON.stringify(receipt)
        || !body || inspected.kind !== "valid" || JSON.stringify(inspected.output) !== JSON.stringify(output)
        || !observation?.selections?.some(selection => selection.role === "value")
        || recordValue(observation.request?.sourceScope)?.runId !== this.runId
        || JSON.stringify(body.runtimeObservation) !== JSON.stringify(observation)) continue;
      const full = projectToolReceipt(JSON.stringify({ ...body, resultRef: ref }), receipt);
      let carrier = full;
      const matchesWire = (value: string) => digest(JSON.stringify([id, value])) === shown.outputDigest;
      if (!matchesWire(full)) {
        if (body.schema !== "agentloop.mcpToolResult/v1") continue;
        const record = structuredEvidenceRecord({ ...entry, content: full });
        if (!record?.structuredEvidence || !matchesWire(projectToolReceipt(prunedToolMarker(record), receipt))) continue;
        carrier = projectToolReceipt(record.structuredEvidence, receipt);
      }
      try {
        const assessment = await verify({ resultId: ref.resultId, version, toolCallId: id,
          actionId: receipt.execution.actionId, selections: [] });
        if (!validResultAssessment(assessment) || assessment.kind === "unavailable"
          || (assessment.kind === "context" ? assessment.decisionUses : assessment.replaces)) continue;
        // An exact observation may cover less than the producer's assessment.
        // Check both, including scope/status, on the actual typed carrier.
        const selectors = [...observation.selections, ...(assessment.kind === "result" ? assessment.selections : [])];
        if (selectors.every(selection => {
          const text = selectObservationText(entry.content, selection);
          const pointer = carrier !== full && selection.pointer.startsWith("/raw/structuredContent/")
            ? selection.pointer.slice("/raw".length) : selection.pointer;
          return text !== undefined && (!("sha256" in selection) || digest(text) === selection.sha256)
            && text === selectObservationText(carrier, { ...selection, pointer });
        })) verified.set(id, position);
      } catch { /* Unavailable, revoked or invalid: keep the original exchange. */ }
    }
    return verified;
  }

  async refreshDecisionWorkingSet(messages: readonly ModelMessage[], tools: readonly ModelToolDefinition[], pressure = false): Promise<void> {
    this.reclaimingReadWindows = pressure && this.policy.budgetStrategy === "headroom-v1";
    if (this.policy.executionHistoryProjection !== "current") return;
    const actionDecisionOffered = tools.some(tool => {
      const properties = tool.inputSchema.properties as Record<string, { properties?: Record<string, unknown> }> | undefined;
      return properties?._agentloopContext?.properties?.decision !== undefined;
    });
    if (actionDecisionOffered !== this.actionDecisionOffered) {
      this.actionDecisionOffered = actionDecisionOffered;
      this.contextRevision += 1;
      this.invalidateSnapshot();
    }
    const started = performance.now();
    const events = this.decisionEvents?.();
    const records = events === undefined ? undefined : committedDecisionRecords(events);
    const readable = tools.some(tool => tool.name === "read_result"
      && JSON.stringify(tool.inputSchema).includes("producer_exchange") && JSON.stringify(tool.inputSchema).includes("step_history"));
    // An inline exact handoff is usable even when the next stage offers no
    // tools. History-only retirement still needs a callable reader below.
    const releaseNativeExchanges = records !== undefined && this.model.completedExchangePolicy === "releasable";
    const exactReader = (pressure || this.capacityReads.size > 0) && releaseNativeExchanges && tools.some(tool => {
      if (tool.name !== "read_result") return false;
      const fields = recordValue(tool.inputSchema.properties);
      const views = recordValue(fields?.view)?.enum;
      return Array.isArray(views) && ["result", "step_history", "producer_exchange"].every(view => views.includes(view))
        && recordValue(fields?.resultId)?.type === "string" && recordValue(fields?.toolCallId)?.type === "string";
    });
    const {covered:domainCovered, replacements, reasons, declared} = await this.verifiedDomainResults(releaseNativeExchanges ? events : undefined);
    const derived = deriveDecisionWorkingSet({ runId: this.runId, messages, currentView: this.decisionView, domainCovered, domainReplacements:replacements, domainReasons:reasons,
      rereadableFrontier: exactReader && events && records
        ? await this.rereadableFrontier(events, records, pressure ? undefined : this.capacityReads) : undefined,
      // Revalidate already retired reads, but never let one pressure event
      // put future reads into permanent aggressive eviction mode.
      releaseConsumedReads: this.policy.budgetStrategy === "headroom-v1" && (pressure
        || new Set(this.workingSet?.evidenceInventory.filter(entry =>
          entry.transportResidency === "durable_history" && entry.disposition === "current"
          && !entry.domainSelections && !entry.replacedBy && this.absorbedToolCallIds.has(entry.toolCallId))
          .map(entry => entry.toolCallId))),
      releaseNativeExchanges,
      requireInlineEvidence: !readable,
      reasoningHistoryPolicy: this.model.reasoningHistoryPolicy,
      // An effectful committed result must be consumed once beside its actual call.
      // Otherwise old retained loads become the native conversation frontier
      // while the new effect only appears in structured context, encouraging
      // another proposal for an operation that already ran. Subsequent
      // committed decisions can release it through the ordinary projection.
      retainUnconsumedEffects: true,
      retainUnconsumedReads: this.policy.budgetStrategy === "headroom-v1",
      materializeObservations: readable,
      // Preserve large native read windows' first-consumption protection and
      // reference lifecycle instead of pinning expanded bodies in fixed state.
      evidenceEntryCharacters: this.policy.largeToolResultProjectionCharacters,
      // Reserve room for authority, semantic state and native continuation.
      // A character is at most one token in the existing conservative estimate;
      // overflow stays native rather than becoming an opaque fixed prompt.
      evidenceBudgetCharacters: Math.max(0, Math.floor((this.policy.contextWindowTokens - this.policy.outputReserveTokens - this.policy.safetyMarginTokens
        - this.estimateInvocationTokens(tools, { ...this.runtimeContextBase, id: "evidence-budget" }, [])) / 2)),
      ...(records === undefined ? {} : { records }) });
    this.semanticObservationCount = records?.observations.length ?? messages.filter(message => message.role === "tool").length;
    this.decisionTransportDiagnostics = derived.transportDiagnostics;
    this.reconciledToolCallIds = new Set(derived.reconciledToolCallIds);
    this.unsafeEffectToolCallIds = new Set(derived.unsafeEffectToolCallIds);
    this.historicalToolCallIds = new Set(derived.historicalToolCallIds);
    const released = derived.view.semanticSource === "committed_events"
      && releaseNativeExchanges && derived.history !== undefined;
    const gaps = [...derived.view.gaps];
    this.absorbedToolCallIds = released ? new Set(derived.archived) : new Set();
    this.protectedNativeReads = derived.protectedNativeReads;
    this.capacityReads = new Set([...derived.capacityReads].filter(id => this.absorbedToolCallIds.has(id)));
    this.retainedDomainClaims = new Set([...derived.domainClaims].filter(id => !this.absorbedToolCallIds.has(id)));
    for (const id of this.protectedNativeReads) {
      const reason = this.prunedToolResults.get(id)?.reason;
      if (this.retainedDomainClaims.has(id) || reason === "budget" || reason === "large_tool_result") this.prunedToolResults.delete(id);
    }
    if (released && this.currentSkillInstructions !== undefined) {
      const instructions = this.currentSkillInstructions();
      const superseded = new Set((this.decisionEvents?.() ?? []).filter(event => {
        const activation = event.data.skillActivation as Record<string, unknown> | undefined;
        return event.type === "tool.completed" && event.data.toolName === "load_skill" && !event.data.isError
          && event.data.invocationStatus === "completed" && event.data.operationStatus === "succeeded"
          && instructions.some(current => current.sourceToolCallId !== event.data.toolCallId
            && activation?.skillId === current.activation.skillId && activation.contentHash === current.activation.contentHash
            && activation.actorUserId === current.activation.actorUserId
            && activation.packageHash === current.activation.packageHash && activation.runId === current.activation.runId
            && activation.planId === current.activation.planId && activation.stepId === current.activation.stepId
            && typeof event.data.result === "string" && digest(event.data.result) === current.bodySha256
            && (this.decisionEvents?.() ?? []).some(commit => commit.type === "tool.result_committed"
              && commit.data.toolCallId === event.data.toolCallId && commit.data.resultSha256 === current.bodySha256
              && commit.data.resultCharacters === current.body.length));
      }).map(event => String(event.data.toolCallId)));
      for (const message of messages) {
        if (message.role !== "assistant" || !message.toolCalls?.length
          || message.reasoningContent !== undefined && this.model.reasoningHistoryPolicy !== "releasable") continue;
        if (message.toolCalls.every(call => call.name === "load_skill" && superseded.has(call.id)
          && messages.some(result => result.role === "tool" && result.toolCallId === call.id && !result.isError))) {
          message.toolCalls.forEach(call => this.absorbedToolCallIds.add(call.id));
        }
      }
    }
    if (derived.archived.size && !released) gaps.push("History remains native: explicit provider release support and exact inline coverage or an authorized history reader are required.");
    const projection = this.domainContextProjection;
    const selected = new Set(projection?.coveredResultSourceIds);
    const evidenceInventory = derived.view.evidenceInventory.map(entry => {
      const replacement = derived.replaced.get(entry.toolCallId);
      if (replacement && this.absorbedToolCallIds.has(entry.toolCallId)) return { ...entry,
        replacedBy: [...new Set(replacement.calls)] };
      if (!projection || !domainCovered.has(entry.toolCallId) || !this.absorbedToolCallIds.has(entry.toolCallId)) return entry;
      return { ...entry, domainSelections: projection.sources.filter(source => selected.has(source.id)
        && source.sourceId === entry.resultRef.resultId).map(source => ({
        version: source.version, selection: source.selection!, contentPointer: projection.coveredResultPointers?.[source.id] ?? source.selection!,
      })) };
    });
    // Positive, per-target evidence for a narrower tool surface only. A missing
    // use, conflicting replacement, retained dependency or inaccessible result
    // leaves normal acquisition and repair available.
    const witnesses = [...derived.replaced.values()];
    const requested = new Set([...selected, ...(projection?.replacedContextSourceIds ?? [])]);
    const ready = !reasons.size && declared.size > 0 && declared.size === derived.replaced.size && !projection?.needs.length
      && projection?.sources.every(source => !source.unresolved && (!requested.has(source.id)
        || evidenceInventory.some(entry => entry.resultRef.resultId === source.sourceId
          && (entry.replacedBy?.length || entry.domainSelections?.length))))
      && [...declared].every(id => evidenceInventory.some(e => e.toolCallId === id && e.replacedBy?.length))
      && witnesses.every(w => w.calls.every(id => evidenceInventory.some(e => e.toolCallId === id && e.domainSelections?.length)))
      && !derived.view.items.some(item => item.category === "unknown" || item.category === "conflict")
      && !derived.view.rejectedUpdates?.length;
    this.candidateTargets = new Set(ready ? witnesses.flatMap(w => w.targets) : []);
    const progress = derived.view.progress;
    const domainRefs = evidenceInventory.filter(entry => entry.domainSelections?.length).map(entry => entry.resultRef.resultId);
    const next: DecisionWorkingSet = { ...derived.view, gaps, evidenceInventory,
      ...(progress && domainRefs.length ? { progress: { ...progress, evidence: { ...progress.evidence,
        projectedResultRefs: [...new Set([...progress.evidence.projectedResultRefs, ...domainRefs])],
      } } } : {}),
      absorbedExchangeCount: released ? derived.view.absorbedExchangeCount : 0,
      retainedExchangeCount: released ? derived.view.retainedExchangeCount : derived.view.retainedExchangeCount + derived.view.absorbedExchangeCount,
      ...(readable && derived.history ? { history: derived.history } : {}),
    };
    if (JSON.stringify(next) !== JSON.stringify(this.workingSet)) {
      this.workingSet = next;
      this.contextRevision += 1;
      this.invalidateSnapshot();
    }
    this.decisionProjectionMs = performance.now() - started;
  }

  get contextSummary(): string | undefined {
    return this.summary;
  }

  /**
   * Runtime repair/convergence instructions are not user turns. Updating this
   * server-authored directive creates a new Context snapshot for the next
   * model invocation while leaving the canonical transcript untouched.
   */
  setRuntimeDirective(value: string | undefined): void {
    const normalized = value?.trim() || undefined;
    if (this.runtimeDirective === normalized) return;
    this.runtimeDirective = normalized;
    this.contextRevision += 1;
    this.invalidateSnapshot();
  }

  setAuthoringContext(value: string | undefined): void {
    if (this.authoringContext === value) return;
    this.authoringContext = value;
    this.contextRevision += 1;
    this.invalidateSnapshot();
  }

  /**
   * Persistent server-authored guidance discovered while a leaf is running.
   * Unlike a repair directive this survives later execution-feedback updates,
   * so the next model invocation receives the newly established context.
   */
  applyRuntimePromptAugmentations(values: readonly RuntimePromptAugmentation[]): readonly string[] {
    const applied: string[] = [];
    for (const value of values) {
      const content = value.content.trim();
      if (content.length === 0) continue;
      const normalized = { ...value, content };
      const existing = this.runtimePromptAugmentations.get(normalized.id);
      if (existing !== undefined && existing.content === normalized.content) continue;
      this.runtimePromptAugmentations.set(normalized.id, normalized);
      applied.push(normalized.id);
    }
    if (applied.length === 0) return applied;
    this.contextRevision += 1;
    this.invalidateSnapshot();
    return applied;
  }

  setDomainContextProjection(value: DomainContextProjection | undefined, input: {
    readonly status?: "current" | "stale" | "unavailable";
    readonly extensionId?: string;
  } = {}): void {
    const status = input.status ?? "current";
    const extensionId = value?.extensionId ?? input.extensionId;
    if (JSON.stringify(this.domainContextProjection) === JSON.stringify(value)
      && this.domainContextStatus === status && this.domainContextExtensionId === extensionId) return;
    this.domainCarrier = undefined;
    this.domainContextProjection = value === undefined ? undefined : structuredClone(value);
    this.domainContextStatus = status;
    this.domainContextExtensionId = extensionId;
    this.contextRevision += 1;
    this.invalidateSnapshot();
  }

  get runtimeContextRevision(): number {
    return this.contextRevision;
  }

  /**
   * Per-model-step server guidance is separate from repair directives: it
   * describes the current loop turn and expected handoff without pretending to
   * be user transcript or durable Plan state.
   */
  setDecisionContextProtocol(value: string | undefined): void {
    if (value === this.decisionContextProtocol) return;
    this.decisionContextProtocol = value;
    this.contextRevision += 1;
    this.invalidateSnapshot();
  }

  setRuntimeStepFrame(value: string | undefined, sources: readonly ContextProjectionNeed[] = [], typedValue?: Readonly<Record<string, unknown>>): void {
    const normalized = value?.trim() || undefined;
    if (typedValue !== undefined && JSON.stringify(typedValue) !== normalized) throw new TypeError("Stale typed Runtime step frame");
    const nextSources = normalized === undefined ? [] : sources;
    if (this.runtimeStepFrame === normalized && JSON.stringify(this.runtimeStepFrameSources) === JSON.stringify(nextSources)
      && (this.typedRuntimeStepFrame !== undefined) === (typedValue !== undefined)) return;
    this.runtimeStepFrame = normalized;
    this.typedRuntimeStepFrame = typedValue === undefined ? undefined : structuredClone(typedValue);
    this.runtimeStepFrameSources = nextSources.map(source => Object.freeze({ ...source }));
    this.contextRevision += 1;
    this.invalidateSnapshot();
  }

  setPromptProjectionPolicy(value: PromptProjectionDecision | undefined): void {
    if (samePromptProjectionPolicy(this.promptProjectionPolicy, value)) return;
    this.promptProjectionPolicy = value;
    this.contextRevision += 1;
    this.invalidateSnapshot();
  }

  activeSkillNames(messages: readonly ModelMessage[]): ReadonlySet<string> {
    if (this.currentSkillInstructions) return new Set(this.skillInstructions.map(skill => skill.name));
    const calls = new Map<string, string>();
    for (let index = this.firstKeptMessageIndex; index < messages.length; index += 1) {
      const message = messages[index];
      if (message.role !== "assistant") continue;
      for (const call of message.toolCalls ?? []) {
        if (call.name !== "load_skill") continue;
        const name = skillNameFromArguments(call.arguments);
        if (name !== undefined) calls.set(call.id, name);
      }
    }
    const active = new Set<string>();
    for (let index = this.firstKeptMessageIndex; index < messages.length; index += 1) {
      const message = messages[index];
      if (message.role !== "tool" || message.name !== "load_skill" || message.isError) continue;
      if (this.prunedToolResults.has(message.toolCallId)) continue;
      const name = calls.get(message.toolCallId);
      if (name !== undefined) active.add(name);
    }
    return active;
  }

  async assemble(
    canonicalMessages: readonly ModelMessage[],
    tools: readonly ModelToolDefinition[],
    signal?: AbortSignal,
    candidate?: {
      readonly targetIds: readonly string[];
      readonly narrow?: (estimated: number, usable: number) => Promise<readonly ModelToolDefinition[] | undefined>;
    },
  ): Promise<ContextAssembly> {
    assertClosedToolProtocol(canonicalMessages);
    // Limits are allowed to change across a host-selected model/window update.
    this.policy = resolvePolicy(this.model, this.policyInput);
    this.refreshSkillInstructions();
    await this.refreshDecisionWorkingSet(canonicalMessages, tools);
    this.refreshToolResultCatalog(canonicalMessages);
    const usableInputTokens = this.policy.contextWindowTokens
      - this.policy.outputReserveTokens
      - this.policy.safetyMarginTokens;
    // Trial rendering must not allocate a real snapshot or update supersedesId.
    const revision = this.contextRevision;
    const typedStage = !!this.model.previewInput && !!this.runtimeContextBase.promptSections?.sections.some(section =>
      stageContextForSection(section) !== undefined);
    const projected = typedStage || this.domainContextProjection?.shareableValuePointers?.length
      ? this.buildProjection(canonicalMessages) : [];
    const compression = await selectExecutionCarrier({
      engine: this.compressionEngine, projection: this.domainContextStatus === "current" ? this.domainContextProjection : undefined,
      signal, current: () => revision === this.contextRevision, model: this.model, scale: this.inputScale,
      usableInputTokens, targetInputTokens: Math.min(this.policy.proactiveCompactionTokens,
        usableInputTokens - this.growthTokens - this.summaryReserveTokens),
      typedStage, prepare: (domainContent,directStage) => this.invocation(tools,
        this.currentRuntimeContext({ epoch:this.contextEpoch, domainContent, directStage }), projected),
    });
    if (compression.content !== this.domainCarrier || this.directStage !== compression.directStage) {
      this.directStage = compression.directStage;
      this.domainCarrier = compression.content;
      this.contextRevision++;
      this.invalidateSnapshot();
    }
    let runtimeContext = this.currentRuntimeContext();
    const candidateSupported = () => candidate?.targetIds.length && candidate.targetIds.every(id => this.candidateTargets.has(id));
    if (candidate && !candidate.narrow && !candidateSupported()) {
      throw new AppError("TOOL_POLICY_DENIED", "Candidate evidence changed during assembly", 409);
    }
    // The callback rebuilds the ordinary execution catalog at most once. Check
    // the resulting request from scratch, including authorization and headroom.
    const reassemble = async (estimate: number) => {
      if (!candidate?.narrow || !candidateSupported()) return;
      const reduced = await candidate.narrow(estimate, usableInputTokens);
      if (reduced) return this.assemble(canonicalMessages, reduced, signal, {targetIds: candidate.targetIds});
    };
    let fixedTokens = this.estimateInvocationTokens(tools, runtimeContext, []);
    const headroom = this.policy.budgetStrategy === "headroom-v1";
    const canReclaim = headroom || (this.verifyDomainResultRead && this.model.completedExchangePolicy === "releasable"
      && canonicalMessages.some(message => message.role === "assistant" && message.executionHistoryBasis?.presentedRead));
    if (fixedTokens >= usableInputTokens && canReclaim) {
      await this.refreshDecisionWorkingSet(canonicalMessages, tools, true);
      this.refreshToolResultCatalog(canonicalMessages);
      runtimeContext = this.currentRuntimeContext();
      fixedTokens = this.estimateInvocationTokens(tools, runtimeContext, []);
    }
    if (fixedTokens >= usableInputTokens) {
      const reduced = await reassemble(fixedTokens);
      if (reduced) return reduced;
      throw contextBudgetError("System prompt, protected Skill instructions and Tool schemas leave no message budget", {
        ...this.capacityDiagnostics(canonicalMessages, tools, runtimeContext),
        fixedTokens,
        usableInputTokens,
        protectedSkillInstructions: this.skillInstructionDiagnostics(),
      });
    }

    let { projection, estimatedInputTokens } = await this.prepareProjection(
      canonicalMessages, tools, runtimeContext, usableInputTokens,
    );

    if (headroom) this.refreshHeadroom(canonicalMessages, tools, runtimeContext);
    // Legacy only retries on a real overflow. Do not enable general headroom
    // pruning there, or permanently change the retention policy on later turns.
    if (canReclaim
      && estimatedInputTokens + (headroom ? this.growthTokens + this.summaryReserveTokens : 0) > usableInputTokens) {
      await this.refreshDecisionWorkingSet(canonicalMessages, tools, true);
      this.refreshToolResultCatalog(canonicalMessages);
      runtimeContext = this.currentRuntimeContext();
      fixedTokens = this.estimateInvocationTokens(tools, runtimeContext, []);
      ({ projection, estimatedInputTokens } = await this.prepareProjection(canonicalMessages, tools, runtimeContext, usableInputTokens));
      if (headroom) this.refreshHeadroom(canonicalMessages, tools, runtimeContext);
    }

    if (estimatedInputTokens + (headroom ? this.growthTokens + this.summaryReserveTokens : 0) > usableInputTokens) {
      const reduced = await reassemble(estimatedInputTokens);
      if (reduced) return reduced;
    }
    const targetInputTokens = Math.min(usableInputTokens - (headroom ? this.growthTokens + this.summaryReserveTokens : 0), this.policy.proactiveCompactionTokens);
    const artifactEvidenceWithinWindow = hasArtifactEvidenceBoundary(canonicalMessages, this.firstKeptMessageIndex);
    const loadedSkillWithinWindow = hasUnprunedLoadedSkillResult(
      canonicalMessages,
      this.firstKeptMessageIndex,
      this.prunedToolResults,
    );
    const deferProactiveCompaction = estimatedInputTokens > targetInputTokens
      && estimatedInputTokens <= usableInputTokens
      && !headroom
      && this.policy.deferProactiveCompactionForArtifactEvidence
      && (artifactEvidenceWithinWindow || loadedSkillWithinWindow);
    if (deferProactiveCompaction) {
      await this.emitEvent({
        type: "context.compaction.skipped",
        data: {
          contextEpoch: this.contextEpoch,
          estimatedInputTokens,
          usableInputTokens,
          targetInputTokens,
          reason: artifactEvidenceWithinWindow
            ? "artifact_evidence_within_usable_window"
            : "loaded_skill_within_usable_window",
        },
      });
    }
    // Choose the boundary before asking for a summary. A soft target must
    // never cause another compression of the same decision in this assembly.
    const withinCapacity = estimatedInputTokens + this.growthTokens + this.summaryReserveTokens <= usableInputTokens;
    const unchangedAfterSummary = this.summary !== undefined && withinCapacity && estimatedInputTokens > targetInputTokens
      && this.readAccounting?.context === runtimeContext
      && JSON.stringify(this.readAccounting.messages) === JSON.stringify(projection)
      && JSON.stringify(this.readAccounting.tools) === JSON.stringify(tools);
    if (!deferProactiveCompaction && !unchangedAfterSummary && estimatedInputTokens > targetInputTokens) {
      let compacted = false;
      try {
        compacted = await this.compact(canonicalMessages, tools, runtimeContext, estimatedInputTokens, signal);
      } catch (error) {
        if (signal?.aborted || this.currentRuntimeContext() !== runtimeContext
          || estimatedInputTokens > usableInputTokens || headroom) throw error;
        await this.emitEvent({
          type: "context.compaction.skipped",
          data: {
            contextEpoch: this.contextEpoch,
            estimatedInputTokens,
            usableInputTokens,
            targetInputTokens,
            reason: "nonessential_compaction_failed",
            ...errorEventDetails(error),
          },
        });
      }
      if (compacted) {
        projection = this.buildProjection(canonicalMessages);
        runtimeContext = this.currentRuntimeContext();
        fixedTokens = this.estimateInvocationTokens(tools, runtimeContext, []);
        estimatedInputTokens = this.estimateInvocationTokens(tools, runtimeContext, projection);
      }
    }

    if (headroom && estimatedInputTokens + this.growthTokens + this.summaryReserveTokens > usableInputTokens) {
      // Unknown-size tools have already committed their original Result. Only
      // project rereadable, non-selected outputs; deliberate evidence windows
      // remain protected until their first consumption.
      for (let index = canonicalMessages.length - 1; index >= this.firstKeptMessageIndex; index--) {
        const message = canonicalMessages[index];
        if (message.role !== "tool" || message.name === "load_skill" || this.isCurrentReferenceWindow(canonicalMessages, index)
          || this.protectedNativeReads.has(message.toolCallId) || message.isError
          || message.executionOutcome?.operationStatus === "failed" || message.executionOutcome?.operationStatus === "unknown") continue;
        const ref = resultRefFromContent(message.content);
        if (!ref) continue;
        const record: PrunedToolResult = { toolCallId: message.toolCallId, toolName: message.name, originalCharacters: message.content.length,
          sha256: digest(message.content), reason: "budget", resultRef: ref };
        const previous = this.prunedToolResults.get(message.toolCallId);
        this.prunedToolResults.set(message.toolCallId, record);
        const nextProjection = this.buildProjection(canonicalMessages);
        const next = this.estimateInvocationTokens(tools, runtimeContext, nextProjection);
        if (next >= estimatedInputTokens) {
          if (previous) this.prunedToolResults.set(message.toolCallId, previous); else this.prunedToolResults.delete(message.toolCallId);
          continue;
        }
        projection = nextProjection; estimatedInputTokens = next;
        await this.emitEvent({ type: "context.tool_outputs_projected", data: { reason: "unknown_output_capacity", toolResults: [record],
          contentRead: false, originalPreserved: true } });
        if (next + this.growthTokens + this.summaryReserveTokens <= usableInputTokens) break;
      }
    }

    if (estimatedInputTokens > usableInputTokens || headroom && estimatedInputTokens + this.growthTokens + this.summaryReserveTokens > usableInputTokens) {
      throw contextBudgetError("Context remains over budget after pruning and structured compaction", {
        ...this.capacityDiagnostics(canonicalMessages, tools, runtimeContext),
        estimatedInputTokens,
        usableInputTokens,
        contextEpoch: this.contextEpoch,
        runtimeContextId: runtimeContext.id,
        ...(runtimeContext.supersedesId === undefined ? {} : { supersedesRuntimeContextId: runtimeContext.supersedesId }),
        runtimeContextSha256: digest(runtimeContext.content),
        phase: runtimeContext.phase,
        firstKeptMessageIndex: this.firstKeptMessageIndex,
        compression: compression.diagnostics,
        reason: "no_feasible_retention_boundary", nextAction: "batch_required_input_or_increase_capacity",
      });
    }
    if (candidate && !candidate.narrow && !candidateSupported()) {
      throw new AppError("TOOL_POLICY_DENIED", "Candidate evidence changed during projection", 409);
    }
    this.readCapacityTokens = headroom ? Math.max(0, usableInputTokens - estimatedInputTokens - this.summaryReserveTokens
      - Math.min(this.model.limits.maxOutputTokens, this.policy.outputReserveTokens)) : 0;
    this.readForecastTokens = Math.max(0, this.growthTokens - Math.min(this.model.limits.maxOutputTokens, this.policy.outputReserveTokens));
    this.readAccounting = { tools, context: runtimeContext, messages: projection };
    const lifecycleProjectionDiagnostics = this.policy.lifecycleProjection === "shadow-v1"
      ? this.shadowLifecycleProjection(projection)
      : undefined;

    await this.emitEvent({
      type: "context.assembled",
      data: {
        contextEpoch: this.contextEpoch,
        contextRevision: this.contextRevision,
        runtimePromptAugmentationIds: this.runtimePromptAugmentationIds(),
        compression: compression.diagnostics,
        canonicalMessageCount: canonicalMessages.length,
        projectedMessageCount: projection.length,
        estimatedInputTokens,
        uncalibratedInputTokens: Math.floor(estimatedInputTokens / this.inputScale),
        inputUsageScale: this.inputScale,
        remainingInputTokens: usableInputTokens - estimatedInputTokens,
        fixedInputTokens: fixedTokens,
        projectedHistoryTokens: estimatedInputTokens - fixedTokens,
        recoveryHeadroomAtRisk: usableInputTokens - estimatedInputTokens < this.policy.outputReserveTokens,
        usableInputTokens,
        prunedToolResultCount: this.prunedToolResults.size,
        hasSummary: this.summary !== undefined,
        ...(headroom ? { budget: { ...this.capacityDiagnostics(canonicalMessages, tools, runtimeContext), readCapacityTokens: this.readCapacityTokens } } : {}),
        skillInstructions: this.skillInstructionDiagnostics(),
        skillReloadRequired: this.skillReloads,
        executionHistoryPolicy: this.policy.executionHistoryProjection === "current" ? EXECUTION_HISTORY_POLICY : "canonical",
        ...(this.policy.lifecycleProjection === "shadow-v1" ? {
          lifecycleProjection: "shadow-v1",
          lifecycleProjectionDiagnostics,
        } : {}),
        ...this.historyProjectionTelemetry(canonicalMessages),
      },
    });
    return {
      messages: projection,
      runtimeContext: this.withHistoryContext(runtimeContext, projection),
      estimatedInputTokens,
      usableInputTokens,
      contextEpoch: this.contextEpoch,
      contextRevision: this.contextRevision,
      runtimePromptAugmentationIds: this.runtimePromptAugmentationIds(),
    };
  }

  /**
   * A provider may terminate empty even while a usable context still fits its
   * advertised window.  Completion repair is one such exceptional boundary:
   * compact once before asking again, rather than repeating the identical
   * oversized transcript and treating the empty result as an answer.
   */
  async forceCompactForCompletionRepair(
    canonicalMessages: readonly ModelMessage[],
    tools: readonly ModelToolDefinition[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    assertClosedToolProtocol(canonicalMessages);
    this.policy = resolvePolicy(this.model, this.policyInput);
    this.refreshSkillInstructions();
    await this.refreshDecisionWorkingSet(canonicalMessages, tools, true);
    this.refreshToolResultCatalog(canonicalMessages);
    const runtimeContext = this.currentRuntimeContext();
    if (this.policy.budgetStrategy === "headroom-v1") this.refreshHeadroom(canonicalMessages, tools, runtimeContext);
    const { estimatedInputTokens: estimatedTokensBefore } = await this.prepareProjection(
      canonicalMessages, tools, runtimeContext,
      this.policy.contextWindowTokens - this.policy.outputReserveTokens - this.policy.safetyMarginTokens,
    );
    const compacted = await this.compact(canonicalMessages, tools, runtimeContext, estimatedTokensBefore, signal);
    if (!compacted) {
      await this.emitEvent({
        type: "context.compaction.skipped",
        data: {
          contextEpoch: this.contextEpoch,
          estimatedInputTokens: estimatedTokensBefore,
          reason: "completion_repair_has_no_compactable_history",
        },
      });
    }
    return compacted;
  }

  /** The ordinary and completion-repair paths share the same neutral projections. */
  private async prepareProjection(
    canonicalMessages: readonly ModelMessage[],
    tools: readonly ModelToolDefinition[],
    runtimeContext: RuntimeContextSnapshot,
    usableInputTokens: number,
  ): Promise<{ projection: ModelMessage[]; estimatedInputTokens: number }> {
    const newlyStructured = this.projectStructuredEvidenceToolResults(canonicalMessages);
    if (newlyStructured.length > 0) {
      await this.emitEvent({
        type: "context.tool_outputs_projected",
        data: {
          contextEpoch: this.contextEpoch,
          reason: "structured_evidence",
          toolResults: newlyStructured,
        },
      });
    }

    const newlyStructuredResults = this.projectStructuredToolResults(canonicalMessages);
    if (newlyStructuredResults.length > 0) {
      await this.emitEvent({
        type: "context.tool_outputs_projected",
        data: {
          contextEpoch: this.contextEpoch,
          reason: "structured_tool_result",
          toolResults: newlyStructuredResults,
        },
      });
    }

    const newlyProjected = this.projectLargeToolResults(canonicalMessages, tools, runtimeContext, usableInputTokens);
    if (newlyProjected.length > 0) {
      await this.emitEvent({
        type: "context.tool_outputs_projected",
        data: {
          contextEpoch: this.contextEpoch,
          thresholdCharacters: this.lastLargeToolResultProjectionThreshold ?? this.largeToolResultProjectionCharacters(),
          previewCharacters: this.lastLargeToolResultPreviewThreshold ?? this.largeToolResultPreviewCharacters(),
          adaptive: this.adaptiveProjectionEnabled(),
          toolResults: newlyProjected,
        },
      });
    }

    let projection = this.buildProjection(canonicalMessages);
    let estimatedInputTokens = this.estimateInvocationTokens(tools, runtimeContext, projection);
    if (estimatedInputTokens > this.policy.proactiveCompactionTokens) {
      const beforePrune = estimatedInputTokens;
      const newlyPruned = this.pruneOldToolOutputs(
        canonicalMessages,
        tools,
        runtimeContext,
        Math.min(usableInputTokens, this.policy.proactiveCompactionTokens),
      );
      if (newlyPruned.length > 0) {
        projection = this.buildProjection(canonicalMessages);
        estimatedInputTokens = this.estimateInvocationTokens(tools, runtimeContext, projection);
        await this.emitEvent({
          type: "context.tool_outputs_pruned",
          data: {
            contextEpoch: this.contextEpoch,
            estimatedTokensBefore: beforePrune,
            estimatedTokensAfter: estimatedInputTokens,
            toolResults: newlyPruned,
          },
        });
      }
    }

    return { projection, estimatedInputTokens };
  }

  projectToolEvidence(
    canonicalMessages: readonly ModelMessage[],
    evidence: readonly AgentLoopToolEvidence[],
  ): readonly AgentLoopToolEvidence[] {
    // Compatibility entry point. Execution message/pruning state is not an
    // assessment dependency. Return exact selected content, never prune markers.
    return this.selectAssessmentEvidence(evidence);
  }

  selectAssessmentEvidence(evidence: readonly AgentLoopToolEvidence[], requiredToolCallIds: readonly string[] = []): readonly AgentLoopToolEvidence[] {
    return projectDecisionEvidence({ evidence, workingSet: this.workingSet, currentView: this.decisionView,
      reconciledToolCallIds: this.reconciledToolCallIds, unsafeEffectToolCallIds: this.unsafeEffectToolCallIds,
      historicalToolCallIds: this.historicalToolCallIds, requiredToolCallIds });
  }

  private buildProjection(canonicalMessages: readonly ModelMessage[]): ModelMessage[] {
    return this.buildProjectionFrom(canonicalMessages, this.firstKeptMessageIndex);
  }

  private refreshToolResultCatalog(canonicalMessages: readonly ModelMessage[]): void {
    const entries = new Map<string, RuntimeResultContextEntry>();
    for (const message of canonicalMessages) {
      if (message.role !== "tool" || message.isError || this.absorbedToolCallIds.has(message.toolCallId)) continue;
      const value = parseJsonRecord(message.content);
      const ref = resultRefProjection(value?.resultRef) ?? resultRefFromMarker(message.content);
      if (ref === undefined) continue;
      const resultSchema = stringValue(value?.schema);
      const selectors = resultContextSelectors(message.name, value);
      entries.set(ref.resultId, {
        schema: "agentloop.resultContextEntry/v1",
        result: ref,
        kind: "tool",
        producer: { runId: this.runId, toolCallId: message.toolCallId, toolName: message.name },
        ...(resultSchema === undefined ? {} : { resultSchema }),
        ...(selectors === undefined || selectors.length === 0 ? {} : { selectors }),
      });
    }
    const next = [...entries.values()];
    const referenceWorkingSet = contentReferenceWorkingSet(this.releaseAbsorbedExchanges(canonicalMessages));
    const nextCoverage = referenceWorkingSet.coverage;
    const nextRetainedIds = referenceWorkingSet.retainedToolCallIds;
    if (
      JSON.stringify(next) === JSON.stringify(this.resultContextEntries)
      && JSON.stringify(nextCoverage) === JSON.stringify(this.contentReferenceCoverage)
      && sameStringSet(nextRetainedIds, this.retainedContentReferenceWindowToolCallIds)
    ) return;
    this.resultContextEntries = next;
    this.contentReferenceCoverage = nextCoverage;
    this.retainedContentReferenceWindowToolCallIds = nextRetainedIds;
    this.contextRevision += 1;
    this.invalidateSnapshot();
  }

  /** Shadow-only candidate calculation. It uses only identities already in
   * the assembled request and never probes readers or changes pruning. */
  private shadowLifecycleProjection(projectedMessages: readonly ModelMessage[]) {
    const entries = this.workingSet?.currentEvidence ?? [];
    const needs: readonly ContextProjectionNeed[] = scopeContextSources(
      evidenceContextSources({ evidence: { toolCalls: entries } }),
      this.workingSet?.evidenceReferenceScope ?? { runId: this.runId });
    const provisions: ContextProjectionProvision[] = [];
    const presentedTargets = new Set<string>();
    const tools = new Map<string, Extract<ModelMessage, { role: "tool" }>[]>();
    for (const message of projectedMessages) if (message.role === "tool") {
      const group = tools.get(message.toolCallId);
      if (group) group.push(message); else tools.set(message.toolCallId, [message]);
    }
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index], need = needs[index];
      const messages = tools.get(entry.toolCallId);
      // A Result directory/ref or pruning marker is not its selected body.
      // Compare bytes as well as identity; duplicate producers are ambiguous.
      if (messages?.length === 1 && messages[0].name === entry.toolName && messages[0].content === entry.result
        && resultRefFromContent(messages[0].content)?.resultId === entry.resultRef.resultId) {
        const target = `native:${entry.toolCallId}`;
        provisions.push({ ...need, carrier: "native", target });
        presentedTargets.add(target);
      }
      // This is precisely the condition used by currentRuntimeContext to
      // include workingSetWithExactEvidence's lossless block. Canonical mode
      // does not render the block, even if the internal array exists.
      if (this.policy.executionHistoryProjection === "current") {
        const target = `inline:${entry.toolCallId}`;
        provisions.push({ ...need, carrier: "inline", target });
        presentedTargets.add(target);
      }
    }
    const decisions = decideContextProjection({ needs, provisions, presentedTargets });
    const counts = { satisfied: 0, read_required: 0, unsatisfied: 0 };
    const carriers = { native: 0, inline: 0, absent: 0 };
    for (const decision of decisions) { counts[decision.satisfaction]++; carriers[decision.carrier]++; }
    return {
      // Assembly is not wire presentation, consumption or permission to free
      // a body. This stage observes selected evidence, not whole Result data.
      basis: "assembled_selected_evidence", wirePresentation: "unverified", releaseAuthorized: false,
      needCount: needs.length, counts, carriers,
      unexaminedInventoryCount: (this.workingSet?.evidenceInventory.length ?? 0) - entries.length,
      samples: decisions.slice(0, 32).map(({ needId, ...decision }, index) => ({
        needKey: digest(needId).slice(0, 16), sourceKey: contextSourceKey(needs[index]), ...decision })),
      omittedSampleCount: Math.max(0, decisions.length - 32),
    };
  }

  private isCurrentReferenceWindow(messages: readonly ModelMessage[], index: number): boolean {
    const message = messages[index];
    if (message?.role === "tool" && isExplicitContentRead(message)) {
      // A consumed read can still be the exact input of the CURRENT decision.
      // In particular carry prose like "both datasets fully read" is not the
      // data itself. Preserve the current dependency through metadata checks
      // and compaction, whether its native envelope is large or small.
      const required = [...(this.workingSet?.items.flatMap(item => item.evidence) ?? []),
        ...(this.workingSet?.currentDecision?.evidence ?? []),
        ...(this.workingSet?.parallelDecisions?.flatMap(decision => decision.evidence) ?? [])];
      if (required.some(ref => ref.toolCallId === message.toolCallId)) return true;
    }
    // Under capacity admission, consumed windows with immutable Result refs
    // can leave the recent heuristic. Latest-batch reads still reach their
    // first decision intact. Unknown/non-durable evidence stays protected.
    if (this.reclaimingReadWindows && message?.role === "tool" && resultRefFromContent(message.content)
      && messages.slice(index + 1).some(next => next.role === "assistant")) return false;
    if (message?.role === "tool" && this.retainedContentReferenceWindowToolCallIds.has(message.toolCallId)
      && index >= recentProtectionStart(messages, this.firstKeptMessageIndex, this.policy.pruneProtectTokens)) return true;
    // A deliberately selected read belongs to the next decision before it can
    // age into a historical receipt. Envelope/navigation size is not a content
    // disposition. Derive this from committed exchanges so restart has the
    // same first-consumption boundary; no in-memory "seen" flag is needed.
    if (isExplicitContentRead(message) && messages.slice(index + 1).every(next => next.role === "tool")) return true;
    // A complementary tool call does not make a recently acquired value
    // obsolete. Use the existing recent-token budget, not a second cache or
    // an unbounded exemption from compaction.
    return isBoundedReferenceWindow(message)
      && (messages.slice(index + 1).every(message => message.role === "tool")
        || index >= recentProtectionStart(messages, this.firstKeptMessageIndex, this.policy.pruneProtectTokens));
  }

  private buildProjectionFrom(canonicalMessages: readonly ModelMessage[], startIndex: number): ModelMessage[] {
    // Compaction is not semantic release. Preserve exact protected exchanges
    // independently of the recent-tail boundary, using the SAME working-set
    // lifecycle as ordinary projection. Do not pin intervening neutral history.
    const protectedIndexes = new Set<number>();
    const exact = new Set(this.workingSet?.currentEvidence?.map(entry => entry.toolCallId));
    for (let index = 0; index < startIndex; index += 1) {
      const message = canonicalMessages[index];
      if (message.role !== "tool" || exact.has(message.toolCallId) || this.absorbedToolCallIds.has(message.toolCallId)) continue;
      const receipt = message.toolReceipt;
      // Only the working set may discharge a continuation's body. This
      // backstop also applies to unverified, legacy and reconstructed reads.
      const controlRequired = this.protectedNativeReads.has(message.toolCallId) || receipt?.output?.continuation !== undefined
        || ['partial', 'unknown'].includes(receipt?.output?.content?.completeness ?? '') || receipt?.protocolStatus === 'invalid';
      if (!message.isError && message.executionOutcome?.operationStatus !== "unknown"
        && message.executionOutcome?.operationStatus !== "failed" && !controlRequired
        && !this.isCurrentReferenceWindow(canonicalMessages, index)) continue;
      let begin = index;
      while (begin > 0 && canonicalMessages[begin].role === "tool") begin -= 1;
      // Provider tool protocols release whole exchanges, including siblings and
      // private reasoning continuation. Never synthesize a result-only message.
      let end = index + 1;
      while (end < canonicalMessages.length && canonicalMessages[end].role === "tool") end += 1;
      for (let kept = begin; kept < end; kept += 1) protectedIndexes.add(kept);
    }
    const tail: ModelMessage[] = [];
    const source = this.releaseAbsorbedExchanges(canonicalMessages.filter((message, index) => index >= startIndex
      || protectedIndexes.has(index) || this.policy.executionHistoryProjection === "current" && message.role === "user"));
    const history = this.policy.executionHistoryProjection === "current" ? projectExecutionHistory(source).messages : source;
    for (const message of history) {
      // Keep the native call/result exchange in chronological order. Removing a
      // completed write here makes the next model turn lose its immediate action
      // history even if a receipt survives elsewhere in Runtime context. Large
      // write bodies age out only through whole-exchange compaction.
      if (message.role !== "tool") {
        tail.push(message);
        continue;
      }
      if (this.currentSkillInstructions && message.name === "load_skill" && !message.isError) {
        const current = this.skillInstructions.find(skill => skill.sourceToolCallId === message.toolCallId);
        tail.push({ ...message, content: JSON.stringify({ schema: "agentloop.skillInstructionReceipt/v1",
          sourceToolCallId: message.toolCallId,
          residency: current ? "active_runtime_context" : "historical_result",
          ...(current ? { activation: current.activation, bodySha256: current.bodySha256 } : {}),
          instruction: current ? "Exact instructions are in active_skill_instructions."
            : "Historical acknowledged load. Current selection and any required reload are described only by active_skill_instructions and skillReloadRequired.",
        }) });
        continue;
      }
      const pruned = this.prunedToolResults.get(message.toolCallId);
      const withReceipt = projectToolReceipt(pruned === undefined ? message.content : prunedToolMarker(pruned), message.toolReceipt);
      const content = this.retainedDomainClaims.has(message.toolCallId) ? withReceipt : projectMcpTransportAliases(withReceipt);
      tail.push(content === message.content ? message : { ...message, content });
    }
    return tail;
  }

  private releaseAbsorbedExchanges(messages: readonly ModelMessage[]): ModelMessage[] {
    return omitTransferredCalls(messages, this.absorbedToolCallIds);
  }

  private historyProjectionTelemetry(messages: readonly ModelMessage[]): Record<string, unknown> {
    if (this.policy.executionHistoryProjection !== "current") return {};
    const projection = projectExecutionHistory(messages.slice(this.firstKeptMessageIndex));
    return { mergedExchangeCount: projection.mergedExchangeCount, sourceToolCallIds: projection.sourceToolCallIds,
      decisionWorkingSet: this.workingSet === undefined ? undefined : {
        semanticSource: this.workingSet.semanticSource,
        progressState: this.workingSet.progress?.state,
        observationCount: this.semanticObservationCount, reconciledObservationCount: this.reconciledToolCallIds.size,
        pendingObservationCount: this.workingSet.pendingToolCallIds.length,
        projectionMs: this.decisionProjectionMs,
        transport: this.decisionTransportDiagnostics,
        itemCount: this.workingSet.items.length, historicalItemCount: this.workingSet.historicalItemCount,
        absorbedExchangeCount: this.workingSet.absorbedExchangeCount, retainedExchangeCount: this.workingSet.retainedExchangeCount,
        currentEvidenceCount: this.workingSet.currentEvidence?.length ?? 0,
        materializedObservationCount: this.workingSet.materializedObservationCount ?? 0,
        historicalObservationCount: this.workingSet.historicalObservationCount ?? 0,
        rejectionCount: this.workingSet.rejectionCount, gapCount: this.workingSet.gaps.length,
        currentDecisionPresent: this.workingSet.currentDecision !== undefined,
        actionDecisionCount: (this.workingSet.currentDecision ? 1 : 0) + (this.workingSet.parallelDecisions?.length ?? 0),
        currentDecisionEvidenceCount: this.workingSet.currentDecision?.evidence.length ?? 0,
        priorMatchingSuccessCount: this.workingSet.currentDecision?.priorMatchingSuccess?.count ?? 0,
        priorMatchingInvocationCount: this.workingSet.latestCommittedAction?.toolCalls.reduce((sum, call) => sum + (call.priorMatchingInvocation?.count ?? 0), 0) ?? 0,
      } };
  }

  private pruneOldToolOutputs(
    canonicalMessages: readonly ModelMessage[],
    tools: readonly ModelToolDefinition[],
    runtimeContext: RuntimeContextSnapshot,
    usableInputTokens: number,
  ): PrunedToolResult[] {
    const protectedStart = recentProtectionStart(
      canonicalMessages,
      this.firstKeptMessageIndex,
      this.policy.pruneProtectTokens,
    );
    let current = this.estimateInvocationTokens(tools, runtimeContext, this.buildProjection(canonicalMessages));
    const newlyPruned: PrunedToolResult[] = [];
    for (
      let index = this.firstKeptMessageIndex;
      index < protectedStart && current > usableInputTokens;
      index += 1
    ) {
      const message = canonicalMessages[index];
      if (
        message.role !== "tool"
        || message.name === "load_skill"
        || message.isError || this.protectedNativeReads.has(message.toolCallId)
        || this.isCurrentReferenceWindow(canonicalMessages, index)
        || message.executionOutcome?.operationStatus === "failed" || message.executionOutcome?.operationStatus === "unknown"
        || this.prunedToolResults.has(message.toolCallId)
      ) continue;
      const record: PrunedToolResult = {
        toolCallId: message.toolCallId,
        toolName: message.name,
        originalCharacters: message.content.length,
        sha256: digest(message.content),
        reason: "budget",
        resultRef: resultRefFromContent(message.content),
      };
      this.prunedToolResults.set(message.toolCallId, record);
      newlyPruned.push(record);
      const next = this.estimateInvocationTokens(tools, runtimeContext, this.buildProjection(canonicalMessages));
      if (next >= current) {
        this.prunedToolResults.delete(message.toolCallId);
        newlyPruned.pop();
        continue;
      }
      current = next;
    }
    return newlyPruned;
  }

  private projectLargeToolResults(
    canonicalMessages: readonly ModelMessage[],
    tools: readonly ModelToolDefinition[],
    runtimeContext: RuntimeContextSnapshot,
    usableInputTokens: number,
  ): PrunedToolResult[] {
    const newlyProjected: PrunedToolResult[] = [];
    const baseThreshold = this.largeToolResultProjectionCharacters();
    const basePreview = this.largeToolResultPreviewCharacters();
    const candidates: Array<Extract<ModelMessage, { readonly role: "tool" }>> = [];
    this.lastLargeToolResultProjectionThreshold = baseThreshold;
    this.lastLargeToolResultPreviewThreshold = basePreview;
    for (let index = this.firstKeptMessageIndex; index < canonicalMessages.length; index += 1) {
      const message = canonicalMessages[index];
      if (
        message.role !== "tool"
        || message.name === "load_skill"
        || message.isError
        || this.isCurrentReferenceWindow(canonicalMessages, index)
        || this.prunedToolResults.has(message.toolCallId) || this.retainedDomainClaims.has(message.toolCallId)
      ) continue;
      const structuredEvidence = preserveResultRef(
        structuredToolResultProjection(message.name, message.content, message.runtimeObservation ?? unknownObservation()),
        message.content,
      );
      if (structuredEvidence !== undefined) {
        const record: PrunedToolResult = {
          toolCallId: message.toolCallId,
          toolName: message.name,
          originalCharacters: message.content.length,
          sha256: digest(message.content),
          reason: "structured_tool_result",
          structuredEvidence,
          resultRef: resultRefFromContent(message.content),
        };
        this.prunedToolResults.set(message.toolCallId, record);
        newlyProjected.push(record);
        continue;
      }
      if (message.content.length > baseThreshold && !this.protectedNativeReads.has(message.toolCallId)) candidates.push(message);
    }
    if (candidates.length === 0) return newlyProjected;

    const applyThreshold = (threshold: number): void => {
      const previewCharacters = this.previewCharactersForThreshold(threshold, baseThreshold, basePreview);
      for (const message of candidates) {
        this.prunedToolResults.delete(message.toolCallId);
        if (message.content.length <= threshold) continue;
        const preview = message.content.slice(0, previewCharacters);
        this.prunedToolResults.set(message.toolCallId, {
          toolCallId: message.toolCallId,
          toolName: message.name,
          originalCharacters: message.content.length,
          sha256: digest(message.content),
          reason: "large_tool_result",
          preview,
          previewCharacters: preview.length,
          resultRef: resultRefFromContent(message.content),
        });
      }
    };

    applyThreshold(baseThreshold);
    let selectedThreshold = baseThreshold;
    if (this.adaptiveProjectionEnabled()) {
      const targetInputTokens = Math.min(usableInputTokens, this.policy.proactiveCompactionTokens);
      const estimate = (): number => this.estimateInvocationTokens(tools, runtimeContext, this.buildProjection(canonicalMessages));
      if (estimate() <= targetInputTokens) {
        // Search the largest shared window that still fits the actual prompt.
        // This keeps the semantic floor while avoiding a fixed character-to-token
        // guess across English, CJK, JSON escaping, and tool schemas.
        let low = baseThreshold;
        let high = Math.max(baseThreshold, this.policy.largeToolResultProjectionCharacters);
        while (low < high) {
          const midpoint = Math.ceil((low + high) / 2);
          applyThreshold(midpoint);
          if (estimate() <= targetInputTokens) low = midpoint;
          else high = midpoint - 1;
        }
        selectedThreshold = low;
        applyThreshold(selectedThreshold);
      }
    }
    this.lastLargeToolResultProjectionThreshold = selectedThreshold;
    this.lastLargeToolResultPreviewThreshold = this.previewCharactersForThreshold(selectedThreshold, baseThreshold, basePreview);
    for (const message of candidates) {
      const record = this.prunedToolResults.get(message.toolCallId);
      if (record !== undefined) newlyProjected.push(record);
    }
    return newlyProjected;
  }

  private adaptiveProjectionEnabled(): boolean {
    return this.promptProjectionPolicy?.adaptive === true;
  }

  private previewCharactersForThreshold(threshold: number, baseThreshold: number, basePreview: number): number {
    if (threshold <= baseThreshold) return basePreview;
    return Math.min(threshold, Math.max(basePreview, Math.floor(basePreview * threshold / baseThreshold)));
  }

  private projectStructuredToolResults(canonicalMessages: readonly ModelMessage[]): PrunedToolResult[] {
    const newlyProjected: PrunedToolResult[] = [];
    for (let index = this.firstKeptMessageIndex; index < canonicalMessages.length; index += 1) {
      const message = canonicalMessages[index];
      if (
        message.role !== "tool"
        || message.name === "load_skill"
        || message.isError
        || this.isCurrentReferenceWindow(canonicalMessages, index)
        || this.prunedToolResults.has(message.toolCallId) || this.retainedDomainClaims.has(message.toolCallId)
      ) continue;
      const structuredEvidence = preserveResultRef(
        structuredToolResultProjection(message.name, message.content, message.runtimeObservation ?? unknownObservation()),
        message.content,
      );
      if (structuredEvidence === undefined) continue;
      const record: PrunedToolResult = {
        toolCallId: message.toolCallId,
        toolName: message.name,
        originalCharacters: message.content.length,
        sha256: digest(message.content),
        reason: "structured_tool_result",
        structuredEvidence,
        resultRef: resultRefFromContent(message.content),
      };
      this.prunedToolResults.set(message.toolCallId, record);
      newlyProjected.push(record);
    }
    return newlyProjected;
  }

  private projectStructuredEvidenceToolResults(canonicalMessages: readonly ModelMessage[]): PrunedToolResult[] {
    const newlyProjected: PrunedToolResult[] = [];
    for (let index = this.firstKeptMessageIndex; index < canonicalMessages.length; index += 1) {
      const message = canonicalMessages[index];
      if (
        message.role !== "tool"
        || message.name === "load_skill"
        || message.isError
        || this.isCurrentReferenceWindow(canonicalMessages, index)
        || this.prunedToolResults.has(message.toolCallId) || this.retainedDomainClaims.has(message.toolCallId)
      ) continue;
      const record = structuredEvidenceRecord(message);
      if (!record) continue;
      this.prunedToolResults.set(message.toolCallId, record);
      newlyProjected.push(record);
    }
    return newlyProjected;
  }

  private async compact(
    canonicalMessages: readonly ModelMessage[],
    tools: readonly ModelToolDefinition[],
    runtimeContext: RuntimeContextSnapshot,
    estimatedTokensBefore: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) throw new AppError("CANCELLED", "Run was cancelled", 409);
    const revision = this.contextRevision;
    const tailStart = this.selectTailStart(canonicalMessages, tools, runtimeContext);
    if (tailStart === undefined || tailStart <= this.firstKeptMessageIndex) {
      const usable = this.policy.contextWindowTokens - this.policy.outputReserveTokens - this.policy.safetyMarginTokens;
      if (this.policy.budgetStrategy === "headroom-v1") return false;
      if (estimatedTokensBefore > usable) {
        throw contextBudgetError("Context remains over budget: no feasible retention boundary; batch the required input or use a larger model window", {
          ...this.capacityDiagnostics(canonicalMessages, tools, runtimeContext), estimatedInputTokens: estimatedTokensBefore, reason: "no_feasible_retention_boundary",
          nextAction: "batch_required_input_or_increase_capacity", firstKeptMessageIndex: this.firstKeptMessageIndex,
        });
      }
      return false;
    }
    const oldFirstKept = this.firstKeptMessageIndex;
    const activeBefore = this.activeSkillNames(canonicalMessages);
    const sourceToSummarize = omitTransferredCalls(canonicalMessages.slice(oldFirstKept, tailStart), this.capacityReads);
    if (!sourceToSummarize.length) return false;
    this.compactionAttempt += 1;
    const messagesToSummarize = this.policy.executionHistoryProjection === "current"
      ? projectExecutionHistory(sourceToSummarize).messages : sourceToSummarize;
    const usableInputTokens = this.policy.contextWindowTokens
      - this.policy.outputReserveTokens - this.policy.safetyMarginTokens;
    const retainedProjection = this.buildProjectionFrom(canonicalMessages, tailStart);
    assertClosedToolProtocol(retainedProjection);
    // The desired summary size is not an admission limit. Admission uses the
    // actual fixed context and protected tail, with bounded summary headroom.
    // The accepted summary is an input to the summarizer, but the resulting
    // summary replaces it in the next invocation. Count the summary envelope
    // here, not both the old and replacement summary bodies.
    const replacementContext = this.currentRuntimeContext({ summary: "", epoch: this.contextEpoch + 1 });
    const retainedTokens = this.estimateInvocationTokens(tools, replacementContext, retainedProjection);
    const maxTokens = this.replacementSummaryCapacity(usableInputTokens, retainedTokens);
    if (maxTokens < 1) throw contextBudgetError("Protected context leaves no summary budget", { retainedTokens, usableInputTokens });
    const budget: SummaryBudget = {
      targetTokens: Math.min(this.policy.summaryTargetTokens, maxTokens),
      maxTokens,
    };
    const attemptKey = digest(JSON.stringify({ messagesToSummarize, summary: this.summary, budget,
      inputLimit: this.policy.contextWindowTokens, outputLimit: this.policy.summaryMaxOutputTokens }));
    if (this.failedCompaction?.key === attemptKey) {
      await this.emitEvent({ type: "context.compaction.skipped", data: { reason: "unchanged_failed_input_and_budget", attemptKey } });
      throw this.failedCompaction.error;
    }
    await this.emitEvent({
      type: "context.compaction.started",
      data: {
        contextEpoch: this.contextEpoch + 1,
        estimatedTokensBefore,
        summarizeFromMessageIndex: oldFirstKept,
        summarizeToMessageIndexExclusive: tailStart,
        firstKeptMessageIndex: tailStart,
        summaryTargetTokens: budget.targetTokens,
        summaryMaxTokens: budget.maxTokens,
        retainedTokens,
        sourceMessagesSha256: digest(JSON.stringify(messagesToSummarize)),
        protectedContextSha256: digest(runtimeContext.content),
        retainedMessagesSha256: digest(JSON.stringify(retainedProjection)),
      },
    });
    const summaryResult = await this.generateSummary(messagesToSummarize, budget, signal).catch(async (error) => {
      // Provider outages, cancellation and Steer are resumable conditions,
      // not deterministic failures of this input/output budget.
      if (error instanceof ContextBudgetError) this.failedCompaction = { key: attemptKey, error };
      await this.emitEvent({ type: "context.compaction.failed", data: {
        contextEpoch: this.contextEpoch + 1, ...errorEventDetails(error),
      } });
      throw error;
    });
    if (signal?.aborted) throw new AppError("CANCELLED", "Run was cancelled", 409);
    this.refreshSkillInstructions();
    if (this.contextRevision !== revision) {
      await this.emitEvent({ type: "context.compaction.rejected", data: {
        contextEpoch: this.contextEpoch + 1, reason: "context_changed_during_compaction",
      } });
      // Even a soft compaction must never fall through and send the old view.
      throw new AppError("CONFLICT", "Runtime context changed during compaction. Reassemble the current decision.", 409);
    }
    const nextRuntimeContext = this.currentRuntimeContext({ summary: summaryResult.summary, epoch: this.contextEpoch + 1 });
    const estimatedTokensAfter = this.estimateInvocationTokens(tools, nextRuntimeContext, retainedProjection);
    if (estimatedTokensAfter + this.growthTokens + this.summaryReserveTokens > usableInputTokens || estimatedTokensAfter >= estimatedTokensBefore) {
      const details = { estimatedTokensBefore, estimatedTokensAfter, usableInputTokens };
      await this.emitEvent({ type: "context.compaction.rejected", data: { contextEpoch: this.contextEpoch + 1, ...details } });
      const error = contextBudgetError("Context compaction did not produce a smaller usable projection", details);
      this.failedCompaction = { key: attemptKey, error };
      throw error;
    }
    // Commit only after admission. Rejected attempts never advance the source
    // boundary, replace the accepted summary, or expire active Skill bodies.
    this.firstKeptMessageIndex = tailStart;
    this.contextEpoch += 1;
    this.summary = summaryResult.summary;
    this.failedCompaction = undefined;
    this.invalidateSnapshot();
    const activeAfter = this.activeSkillNames(canonicalMessages);
    const expiredSkillNames = [...activeBefore].filter((name) => !activeAfter.has(name));
    for (const name of expiredSkillNames) {
      await this.emitEvent({
        type: "context.skill_body_omitted",
        data: { name, contextEpoch: this.contextEpoch, reason: "load_skill_result_compacted" },
      });
    }
    const compactedToolCallIds = messagesToSummarize
      .filter((message): message is Extract<ModelMessage, { role: "tool" }> => message.role === "tool")
      .map((message) => message.toolCallId);
    await this.emitEvent({
      type: "context.compacted",
      data: {
        contextEpoch: this.contextEpoch,
        estimatedTokensBefore,
        estimatedTokensAfter,
        remainingInputTokens: usableInputTokens - estimatedTokensAfter,
        growthReserveTokens: this.growthTokens,
        summaryReserveTokens: this.summaryReserveTokens,
        firstKeptMessageIndex: this.firstKeptMessageIndex,
        summary: this.summary,
        summarySha256: digest(this.summary),
        estimatedSummaryTokens: estimateTextTokens(this.summary),
        summaryTargetTokens: budget.targetTokens,
        summaryMaxTokens: budget.maxTokens,
        summaryAdmission: estimateTextTokens(this.summary) <= budget.targetTokens ? "target" : "available_context_budget",
        compactionAttempt: this.compactionAttempt,
        compactedToolCallIds,
        expiredSkillNames,
        protectedSkillInstructions: this.skillInstructionDiagnostics(),
        usage: summaryResult.usage,
      },
    });
    await this.onCompactionCommitted?.(this.contextEpoch);
    return true;
  }

  private replacementSummaryCapacity(usable: number, retained: number): number {
    // The replacement text occupies the current request. Only headroom-v1
    // additionally reserves space for the next exchange and its future summary.
    const reserve = this.policy.budgetStrategy === "headroom-v1" ? this.growthTokens + this.summaryReserveTokens : 256;
    return Math.floor(Math.min(this.policy.summaryMaxOutputTokens, usable * 0.2, usable - retained - reserve));
  }

  private selectTailStart(
    canonicalMessages: readonly ModelMessage[],
    tools: readonly ModelToolDefinition[],
    runtimeContext: RuntimeContextSnapshot,
  ): number | undefined {
    if (this.policy.executionHistoryProjection === "current"
      && canonicalMessages.slice(this.firstKeptMessageIndex).every(message => message.role === "user")) return undefined;
    const usable = this.policy.contextWindowTokens
      - this.policy.outputReserveTokens
      - this.policy.safetyMarginTokens;
    const replacementContext = this.currentRuntimeContext({ summary: "", epoch: this.contextEpoch + 1 });
    const baseInputTokens = this.estimateInvocationTokens(tools, replacementContext, []);
    const anchorTokens = baseInputTokens
      + this.policy.summaryMaxOutputTokens
      + 256;
    const tailBudget = Math.max(
      1_000,
      Math.min(this.policy.preserveRecentTokens, Math.floor((usable - anchorTokens) * 0.8)),
    );
    if (tailBudget <= 0) return undefined;
    // Protected exchanges are included independently by buildProjectionFrom.
    // A current read near the beginning must not pin every later neutral turn.
    const candidates: number[] = [];
    for (let index = this.firstKeptMessageIndex + 1; index < canonicalMessages.length; index += 1) {
      if (canonicalMessages[index].role !== "tool") candidates.push(index);
    }
    candidates.push(canonicalMessages.length);
    const originalTokens = this.estimateInvocationTokens(tools, runtimeContext, this.buildProjection(canonicalMessages)) - baseInputTokens;
    const target = Math.min(this.policy.summaryTargetTokens, this.policy.summaryMaxOutputTokens, Math.floor(usable * 0.2));
    const minimum = Math.min(target, estimateTextTokens(SUMMARY_FORMAT));
    // A second exchange is an optimization, never an admission condition.
    // Legacy has no forecast. Its explicit proactive threshold still applies.
    const preferred = Math.min(this.policy.proactiveCompactionTokens, usable - 2 * this.growthTokens - this.summaryReserveTokens);
    return selectSummaryBoundary({ boundaries: candidates, originalTokens, target, minimum, preferred, tailBudget, baseInputTokens,
      measure: index => {
        const retained = this.estimateInvocationTokens(tools, replacementContext, this.buildProjectionFrom(canonicalMessages, index));
        return { retained, capacity: this.replacementSummaryCapacity(usable, retained) };
      } });
  }

  private async generateSummary(
    messages: readonly ModelMessage[],
    budget: SummaryBudget,
    signal?: AbortSignal,
  ): Promise<{
    summary: string;
    usage: Readonly<{ inputTokens?: number; outputTokens?: number }>;
  }> {
    const serializedGroups = serializeCompactionGroups(messages, this.policy.summaryToolResultCharacters);
    const instructions = summaryInstructions(budget.targetTokens);
    const maxOutputTokens = Math.min(this.policy.summaryMaxOutputTokens, Math.ceil(budget.maxTokens * 1.25));
    const inputBudget = this.policy.contextWindowTokens
      - this.policy.safetyMarginTokens
      - maxOutputTokens
      - estimateTextTokens(SUMMARY_SYSTEM_PROMPT)
      - estimateTextTokens(instructions)
      - budget.maxTokens
      - 512;
    if (inputBudget < 1) throw contextBudgetError("Compaction instructions leave no conversation budget", { inputBudget });
    const chunks = chunkSerializedGroups(serializedGroups, inputBudget);
    let summary = this.summary;
    let inputTokens = 0;
    let outputTokens = 0;
    for (let index = 0; index < chunks.length; index += 1) {
      let accepted = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const prompt = [
          attempt === 0 ? "" : [
            "The previous summarization attempt exceeded the output limit or did not match the required structured summary format and was discarded.",
            "Return a complete replacement summary within the stated budget.",
            "Do not continue the task, do not mention this retry, and do not copy repetitive raw rows.",
          ].join(" "),
          summary === undefined ? "" : `<previous_summary>\n${summary}\n</previous_summary>`,
          `<conversation>\n${chunks[index]}\n</conversation>`,
          instructions,
        ].filter(Boolean).join("\n\n");
        const invocation: ModelInvocation = {
          runId: `${this.runId}:context-compaction:${this.contextEpoch + 1}:${this.compactionAttempt}:${index + 1}:${attempt + 1}`,
          systemPrompt: SUMMARY_SYSTEM_PROMPT,
          phase: "compaction",
          runtimeContext: {
            id: `${this.runId}:compaction:${this.contextEpoch + 1}:${this.compactionAttempt}:${index + 1}:${attempt + 1}`,
            phase: "compaction",
            content: "Summarize only the supplied canonical conversation for the Runtime context projection.",
          },
          messages: [{ role: "user", content: prompt }],
          tools: [],
          maxOutputTokens,
        };
        if (this.policy.budgetStrategy === "headroom-v1") {
          const usable = summaryUsableInput(this.model, invocation, this.policy.safetyMarginTokens);
          const estimated = estimateModelInputTokens(this.model, invocation);
          if (estimated > usable) {
            const size = estimateTextTokens(chunks[index]);
            const pieces = splitSerializedGroup(chunks[index], Math.floor(size * Math.min(0.8, usable / estimated)));
            if (pieces.length < 2) throw contextBudgetError("Minimum compaction input exceeds model capacity", { estimated, usable, reason: "summary_input_capacity" });
            chunks.splice(index, 1, ...pieces);
            attempt -= 1;
            continue;
          }
        }
        const response = await this.completeSummary(invocation, { stage: "generation", chunk: index + 1, chunkCount: chunks.length, attempt: attempt + 1, ...budget }, signal);
        inputTokens += response.usage?.inputTokens ?? 0;
        outputTokens += response.usage?.outputTokens ?? 0;
        if (response.finishReason === "stop" && response.toolCalls.length === 0 && isStructuredSummary(response.content)) {
          summary = response.content.trim();
          accepted = true;
          break;
        }
        await this.emitEvent({ type: "context.compaction.summary.rejected", data: {
          requestId: `${this.runId}:context-compaction:${this.contextEpoch + 1}:${this.compactionAttempt}:${index + 1}:${attempt + 1}`,
          reason: "incomplete_or_unstructured_summary", finishReason: response.finishReason,
          toolCallCount: response.toolCalls.length,
        } });
        const retryableSummaryResponse = response.finishReason === "stop" && response.toolCalls.length === 0;
        if (!retryableSummaryResponse || attempt === 1) {
          throw contextBudgetError("Context summarizer did not return a complete structured summary", {
            finishReason: response.finishReason,
            toolCallCount: response.toolCalls.length,
            chunk: index + 1,
            chunkCount: chunks.length,
            attempt: attempt + 1,
          });
        }
      }
      if (!accepted) throw contextBudgetError("Context compaction had no accepted summary", {
        chunk: index + 1,
        chunkCount: chunks.length,
      });
      // Keep every intermediate replacement within the same bound reserved in
      // the next chunk's input. Otherwise an oversized first summary can make
      // later chunks exceed the model window before final admission runs.
      const reduced = await this.reducePersistedSummary(summary!, budget, index + 1, signal);
      summary = reduced.summary;
      inputTokens += reduced.usage.inputTokens;
      outputTokens += reduced.usage.outputTokens;
    }
    if (summary === undefined) throw contextBudgetError("Context compaction had no summarizable messages");
    return { summary, usage: { inputTokens, outputTokens } };
  }

  private async reducePersistedSummary(
    initialSummary: string,
    budget: SummaryBudget,
    chunk: number,
    signal?: AbortSignal,
  ): Promise<{
    summary: string;
    usage: Readonly<{ inputTokens: number; outputTokens: number }>;
  }> {
    let summary = initialSummary;
    const instructions = summaryInstructions(budget.targetTokens);
    let inputTokens = 0;
    let outputTokens = 0;
    for (let attempt = 0; estimateTextTokens(summary) > budget.targetTokens && attempt < 2; attempt += 1) {
      const requestId = `${this.runId}:context-summary-reduction:${this.contextEpoch + 1}:${this.compactionAttempt}:${chunk}:${attempt + 1}`;
      const response = await this.completeSummary({
        runId: requestId,
        systemPrompt: SUMMARY_SYSTEM_PROMPT,
        phase: "compaction",
        runtimeContext: {
          id: requestId,
          phase: "compaction",
          content: "Reduce only the supplied Runtime context summary without adding facts.",
        },
        messages: [{
          role: "user",
          content: [
            "Rewrite this existing structured summary without adding any facts.",
            `The entire replacement must be at most ${budget.targetTokens} estimated tokens. The current summary is ${estimateTextTokens(summary)} estimated tokens.`,
            "Keep the exact structure, exact identifiers, paths, hashes, errors, constraints, and next action; remove repetition and explanatory prose first.",
            `<summary_to_reduce>\n${summary}\n</summary_to_reduce>`,
            instructions,
          ].join("\n\n"),
        }],
        tools: [],
        maxOutputTokens: Math.min(this.policy.summaryMaxOutputTokens, Math.ceil(budget.targetTokens * 1.25)),
      }, { stage: "reduction", chunk, attempt: attempt + 1, ...budget }, signal);
      inputTokens += response.usage?.inputTokens ?? 0;
      outputTokens += response.usage?.outputTokens ?? 0;
      if (response.finishReason !== "stop" || response.toolCalls.length > 0 || !isStructuredSummary(response.content)) {
        await this.emitEvent({ type: "context.compaction.summary.rejected", data: {
          requestId, reason: "incomplete_or_unstructured_reduction", finishReason: response.finishReason,
          toolCallCount: response.toolCalls.length,
        } });
        break;
      }
      const candidate = response.content.trim();
      if (estimateTextTokens(candidate) >= estimateTextTokens(summary)) {
        await this.emitEvent({ type: "context.compaction.summary.rejected", data: {
          requestId, reason: "reduction_did_not_shrink", estimatedSummaryTokens: estimateTextTokens(summary),
          estimatedCandidateTokens: estimateTextTokens(candidate),
        } });
        break;
      }
      summary = candidate;
    }
    if (estimateTextTokens(summary) > budget.maxTokens) {
      throw contextBudgetError("Context summary exceeds the persisted summary budget", {
        estimatedSummaryTokens: estimateTextTokens(summary),
        summaryTargetTokens: budget.targetTokens,
        summaryMaxTokens: budget.maxTokens,
      });
    }
    return { summary, usage: { inputTokens, outputTokens } };
  }

  private async completeSummary(
    invocation: ModelInvocation,
    metadata: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<ModelResponse> {
    if (this.policy.budgetStrategy === "headroom-v1") {
      const estimatedInputTokens = estimateModelInputTokens(this.model, invocation);
      const usableInputTokens = summaryUsableInput(this.model, invocation, this.policy.safetyMarginTokens);
      if (estimatedInputTokens > usableInputTokens) throw contextBudgetError("Compaction request exceeds model input capacity", {
        estimatedInputTokens, usableInputTokens, reason: "summary_input_capacity", stage: metadata.stage });
    }
    const base = { phase: "compaction", contextEpoch: this.contextEpoch + 1, requestId: invocation.runId, ...metadata };
    // Persist the exact neutral invocation before dispatch and the complete
    // returned candidate before validation. RunService externalizes these
    // bodies as private content-addressed diagnostics, not Tool evidence.
    await this.emitEvent({ type: "context.compaction.model.requested", data: { ...base, diagnostic: { invocation } } });
    const response = await completeWithRequestTelemetry({
      model: this.model, invocation, signal, base,
      emit: (event) => this.emitEvent(event),
    });
    await this.emitEvent({ type: "context.compaction.model.completed", data: {
      ...base, finishReason: response.finishReason, contentLength: response.content.length,
      estimatedSummaryTokens: estimateTextTokens(response.content), summarySha256: digest(response.content),
      toolCallCount: response.toolCalls.length,
      ...(response.usage === undefined ? {} : { usage: response.usage }),
      diagnostic: { response },
    } });
    return response;
  }

  private async emitEvent(event: RuntimeEvent): Promise<void> {
    await this.emit?.(event.type.startsWith("context.compaction.")
      ? { ...event, data: { ...event.data, compactionAttempt: this.compactionAttempt } }
      : event);
  }

  private invocation(
    tools: readonly ModelToolDefinition[],
    runtimeContext: RuntimeContextSnapshot,
    messages: readonly ModelMessage[],
  ): ModelInvocation {
    runtimeContext = this.withHistoryContext(runtimeContext, messages);
    return {
      runId: this.runId,
      systemPrompt: this.systemPrompt,
      systemPromptSections: this.systemPromptSections,
      phase: runtimeContext.phase,
      runtimeContext,
      messages,
      tools,
      ...(tools.length ? { toolChoice: executionToolChoice(tools) } : {}),
    };
  }

  private estimateInvocationTokens(
    tools: readonly ModelToolDefinition[],
    runtimeContext: RuntimeContextSnapshot,
    messages: readonly ModelMessage[],
  ): number {
    const invocation = this.invocation(tools, runtimeContext, messages);
    const providerEstimate = this.model.estimateInputTokens?.(invocation);
    if (providerEstimate !== undefined) {
      if (!Number.isSafeInteger(providerEstimate) || providerEstimate < 1) {
        throw new TypeError("Model adapter returned an invalid input-token estimate");
      }
      return Math.ceil(providerEstimate * this.inputScale);
    }
    return Math.ceil(estimateModelInputTokens({}, invocation) * this.inputScale);
  }

  /** Worst observed exchange growth plus the next model's permitted output.
   * New/unknown acquisitions still require tool admission; this is not an
   * unbounded-output guarantee or a fixed fraction of the context window. */
  private refreshHeadroom(messages: readonly ModelMessage[], tools: readonly ModelToolDefinition[], context: RuntimeContextSnapshot): void {
    const base = this.estimateInvocationTokens(tools, context, []);
    let largest = 0;
    for (let index = this.firstKeptMessageIndex; index < messages.length; index++) {
      if (messages[index].role !== "assistant") continue;
      const assistant = messages[index] as Extract<ModelMessage, { role: "assistant" }>;
      if (!assistant.toolCalls?.length) continue;
      let end = index + 1;
      while (messages[end]?.role === "tool") end++;
      const results = this.buildProjectionFrom(messages.slice(index, end), 0).filter(message => message.role === "tool");
      largest = Math.max(largest, this.estimateInvocationTokens(tools, context, results) - base);
      index = end - 1;
    }
    this.growthTokens = Math.min(this.model.limits.maxOutputTokens, this.policy.outputReserveTokens) + largest;
    const source = estimateMessages(messages.slice(this.firstKeptMessageIndex)) + (this.summary ? estimateTextTokens(this.summary) : 0);
    this.summaryReserveTokens = Math.min(this.policy.summaryMaxOutputTokens, this.policy.summaryTargetTokens,
      Math.max(estimateTextTokens(SUMMARY_FORMAT), Math.ceil(Math.sqrt(Math.max(1, source) * estimateTextTokens(SUMMARY_FORMAT)))));
  }

  /** Shared batch capacity charged by the actual invocation encoder, including
   * observation identity, envelope and protocol framing. */
  createReadAdmission() {
    if (this.policy.budgetStrategy !== "headroom-v1") return undefined;
    let remaining = this.readCapacityTokens;
    let acquired = 0;
    const forecast = this.readForecastTokens;
    const accounting = this.readAccounting;
    const cost = (content: string) => {
      if (!accounting) return Number.POSITIVE_INFINITY;
      const { tools, context, messages } = accounting;
      const value = parseJsonRecord(content);
      if (value && !value.resultRef) content = JSON.stringify({ ...value, resultRef: { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-4000-8000-000000000000" } });
      const pair: ModelMessage[] = [{ role: "assistant", content: "", toolCalls: [{ id: "budget-read", name: "computer_read_file", arguments: {} }] },
        { role: "tool", name: "computer_read_file", toolCallId: "budget-read", content, isError: false }];
      return Math.max(1, this.estimateInvocationTokens(tools, context, [...messages, ...pair]) - this.estimateInvocationTokens(tools, context, messages));
    };
    const fits = (tokens: number) => tokens + Math.max(forecast, acquired + tokens) <= remaining;
    return { fits: (content: string) => fits(cost(content)),
      commit: (content: string) => { const tokens = cost(content); if (!fits(tokens)) return false; remaining -= tokens; acquired += tokens; return true; },
      take: (requested: number): number => {
      // JSON string transport can expand control characters sixfold. The
      // shared estimator charges ASCII at 1/4 and Unicode at one token; two
      // tokens/serialized character bounds that escaping plus role framing.
      const available = Math.max(0, Math.min(remaining - forecast, (remaining - acquired) / 2));
      const granted = Math.max(0, Math.min(Math.floor(requested), Math.floor(available / 2)));
      remaining -= granted * 2;
      acquired += granted * 2;
      return granted;
    } };
  }

  private capacityDiagnostics(messages: readonly ModelMessage[], tools: readonly ModelToolDefinition[], context: RuntimeContextSnapshot) {
    const replacement = this.currentRuntimeContext({ summary: "", epoch: this.contextEpoch + 1 });
    const fixedTokens = this.estimateInvocationTokens(tools, replacement, []);
    const withoutTools = this.estimateInvocationTokens([], replacement, []);
    const baseRuntimeTokens = this.estimateInvocationTokens([], { ...this.runtimeContextBase, id: "capacity-base" }, []);
    // Use the same last legal boundary as selectTailStart. An early protected
    // read does not make every later, unrelated message necessary evidence.
    const start = messages.length;
    const retained = this.buildProjectionFrom(messages, start);
    const retainedTokens = this.estimateInvocationTokens(tools, replacement, retained);
    const transport = this.decisionTransportDiagnostics;
    return { strategy: this.policy.budgetStrategy, inputUsageScale: this.inputScale, fixedTokens, necessaryEvidenceTokens: Math.max(0, retainedTokens - fixedTokens),
      fixedBreakdown: { authorityAndBaseRuntimeTokens: baseRuntimeTokens, toolSchemaTokens: fixedTokens - withoutTools,
        protectedSkillsAndDynamicRuntimeTokens: withoutTools - baseRuntimeTokens,
        protectedSkillCharacters: this.skillInstructions.reduce((sum, skill) => sum + skill.body.length, 0),
        materializedEvidenceCharacters: this.workingSet?.currentEvidence?.reduce((sum, entry) => sum + entry.result.length, 0) ?? 0 },
      retainedTokens, summaryReserveTokens: this.summaryReserveTokens, growthReserveTokens: this.growthTokens,
      safetyMarginTokens: this.policy.safetyMarginTokens, outputReserveTokens: this.policy.outputReserveTokens,
      usableInputTokens: this.policy.contextWindowTokens - this.policy.outputReserveTokens - this.policy.safetyMarginTokens,
      protectedTailStart: start, firstKeptMessageIndex: this.firstKeptMessageIndex,
      retainedMessageCount: retained.length, toolCount: tools.length,
      ...(transport ? { retainedMembers: transport.retainedMembers, retainedReasons: transport.retainedReasons,
        capacityReleasedReads: transport.capacityReleasedReads, domainTransferred: transport.domainTransferred,
        nativeToolResultCharacters: transport.nativeToolResultCharacters } : {}) };
  }

  private withHistoryContext(context: RuntimeContextSnapshot, messages: readonly ModelMessage[]): RuntimeContextSnapshot {
    const history = executionHistoryContext(messages);
    if (history === undefined) return context;
    const content = history.replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
    return { ...context, id: `${context.id}:history:${digest(history).slice(0, 16)}`, supersedesId: context.id,
      ...appendDynamicPromptSection(context.content, context.promptSections, "runtime.history",
        `<execution_history source="server" encoding="json">\n${content}\n</execution_history>`) };
  }

  private currentRuntimeContext(proposal?: { summary?: string; epoch: number; domainContent?: string; directStage?: boolean }): RuntimeContextSnapshot {
    if (proposal === undefined && this.snapshot !== undefined) return this.snapshot;
    const summary = proposal?.summary ?? this.summary;
    const id = `${this.runId}:${this.runtimeContextBase.phase}:context:${proposal?.epoch ?? this.contextEpoch}:${this.contextRevision}`;
    const typedSection = this.runtimeContextBase.promptSections?.sections.find(section => stageContextForSection(section) !== undefined);
    const typedBase = typedSection && stageContextForSection(typedSection);
    // Only a trusted producer handoff enables a shared encoding root. Old,
    // serialized or opaque host input keeps every existing carrier intact.
    const combine = typedBase !== undefined && ["decisionWorkingSet", "loopStepFrame", "runtimeResultContext"]
      .every(key => !Object.hasOwn(typedBase.assembly.view, key));
    const combineFrame = combine && this.typedRuntimeStepFrame !== undefined;
    const combineWorkingSet = combine && this.policy.executionHistoryProjection === "current";
    const workingSetSources = this.policy.executionHistoryProjection !== "current" ? [] : scopeContextSources(
        evidenceContextSources({ evidence: { toolCalls: this.workingSet?.currentEvidence } }),
        this.workingSet?.evidenceReferenceScope ?? { runId: this.runId });
    const runtimeSources = [...this.runtimeStepFrameSources, ...workingSetSources];
    const resultContext = {
      schema: "agentloop.resultContext/v1",
      results: this.resultContextEntries,
      ...(this.contentReferenceCoverage.length === 0 ? {} : { contentReferenceCoverage: this.contentReferenceCoverage }),
      readProtocol: "Use read_result(resultId) for committed output; use computer_read_file(path, select) for raw files. Copy nextRead to continue. contentReferenceCoverage tracks acquired raw ranges. JSON receipts expose resultPointer for stored values and sourcePointer for the file. Preserve the original Result identity.",
    };
    const dynamicSegments = [
      ...(this.skillReloads.length === 0 ? [] : [
        '<skill_reload_required source="server" encoding="json">',
        JSON.stringify(this.skillReloads).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026"),
        '</skill_reload_required>',
      ]),
      ...(combine || this.policy.executionHistoryProjection !== "current" ? [] : [
        '<decision_working_set source="server" encoding="json">',
        this.serializedWorkingSetWithExactEvidence(),
        '</decision_working_set>',
      ]),
      ...(summary === undefined ? [] : [
        '<structured_summary>',
        summary,
        "</structured_summary>",
        "A summary is an unverified historical index. Exact committed outcomes, currentEvidence, execution effects, completeness and registration records take precedence. Historical failure is not success or resolution; A preview or prepared template is not execution or registration.",
        "<skill_disclosure_rule>",
        "The summary never substitutes for exact Skill instructions. Use the exact current bodies in active_skill_instructions; when no current body is present, load the Skill before applying it. Historical load messages do not select a Skill.",
        "</skill_disclosure_rule>",
      ]),
      ...(combineFrame || this.runtimeStepFrame === undefined ? [] : [
        "<loop_step_frame source=\"server\">",
        this.runtimeStepFrame,
        "</loop_step_frame>",
      ]),
      ...(this.promptProjectionPolicy === undefined ? [] : [
        "<prompt_projection_policy source=\"server\">",
        JSON.stringify(this.promptProjectionPolicy),
        "</prompt_projection_policy>",
      ]),
      ...(combine || this.resultContextEntries.length === 0 && this.contentReferenceCoverage.length === 0 ? [] : [
        "<runtime_result_context source=\"server\">",
        JSON.stringify(resultContext),
        "</runtime_result_context>",
      ]),
      ...(this.runtimeDirective === undefined ? [] : [
        "<runtime_directive>",
        this.runtimeDirective,
        "</runtime_directive>",
      ]),
      ...(this.authoringContext === undefined ? [] : [
        "<runtime_bounded_authoring source=\"server\">", this.authoringContext, "</runtime_bounded_authoring>",
      ]),
      ...[...this.runtimePromptAugmentations.values()].map((augmentation) => [
        `<runtime_prompt_augmentation source=\"server\" id=\"${escapeXmlAttribute(augmentation.id)}\">`,
        augmentation.content,
        "</runtime_prompt_augmentation>",
      ].join("\n")),
    ];
    const blocks: PromptBlock[] = [{ key: "runtime.base", content: this.runtimeContextBase.content,
      contextSources: [contextValueSource("execution:selected-base", this.runtimeContextBase.content,
        { runId: this.runId, phase: this.runtimeContextBase.phase })] }];
    if (this.runtimeContextBase.promptSections !== undefined) {
      assertPromptSections(this.runtimeContextBase.promptSections, this.runtimeContextBase.content);
      blocks[0] = { ...blocks[0], sections: this.runtimeContextBase.promptSections.sections };
    }
    const combinedFrame = combineFrame ? this.typedRuntimeStepFrame : undefined;
    let frame = combinedFrame;
    let hasFixedDecisionGuidance = false;
    const currentDecision = combinedFrame?.currentDecisionView;
    if (currentDecision && typeof currentDecision === "object" && "instruction" in currentDecision
      && currentDecision.instruction === CURRENT_DECISION_VIEW_INSTRUCTION) {
      const { instruction: _guide, ...facts } = currentDecision;
      frame = { ...combinedFrame, currentDecisionView: facts };
      hasFixedDecisionGuidance = true;
    }
    if (combine && typedBase && typedSection) {
      const projected: Record<string, unknown> = this.workingSet === undefined ? {} : projectDecisionWorkingSetForPrompt(this.workingSet);
      const { jsonReadState, ...workingSet } = projected;
      const view = { ...typedBase.assembly.view,
        contextOrganization: { ...typedBase.assembly.view.contextOrganization,
          current: { ...typedBase.assembly.view.contextOrganization.current,
            facts: [...(typedBase.assembly.view.contextOrganization.current.facts ?? []),
              ...(combineFrame ? ["loopStepFrame"] : []),
              ...(this.policy.executionHistoryProjection === "current" ? ["decisionWorkingSet"] : [])],
            ...(this.resultContextEntries.length || this.contentReferenceCoverage.length
              ? { input: [...(typedBase.assembly.view.contextOrganization.current.input ?? []), "runtimeResultContext"] } : {}),
          },
        },
        ...(!combineWorkingSet ? {} : { decisionWorkingSet: {
          ...(this.actionDecisionOffered || this.workingSet?.currentDecision ? { instruction: ACTION_DECISION_INSTRUCTION } : {}),
          ...workingSet, ...(this.policy.jsonReadState && jsonReadState ? { jsonReadState } : {}),
          ...(this.workingSet?.currentEvidence?.length ? { evidenceEncodingInstruction: EVIDENCE_CONTEXT_ENCODING_INSTRUCTION } : {}),
        } }),
        ...(frame === undefined ? {} : { loopStepFrame: frame }),
        ...(this.resultContextEntries.length === 0 && this.contentReferenceCoverage.length === 0 ? {} : { runtimeResultContext: resultContext }),
      };
      const primaryKeys = [...typedBase.assembly.primaryKeys,
        ...(this.policy.executionHistoryProjection === "current" ? ["decisionWorkingSet"] : []),
        ...(combineFrame ? ["loopStepFrame"] : [])];
      const copies = [
        { primary: ["resultBindings"], duplicate: ["loopStepFrame", "currentDecisionView", "contract", "resultBindings"] },
        { primary: ["currentPlanStep", "successCriteria"], duplicate: ["loopStepFrame", "successCriteria"] },
        { primary: ["stepSemanticFrame", "completionBoundary"], duplicate: ["loopStepFrame", "currentDecisionView", "contract", "completionBoundary"] },
        { primary: ["stepSemanticFrame", "completionBoundary"], duplicate: ["loopStepFrame", "currentPlanStepBoundary", "completionBoundary"] },
      ];
      const direct = proposal?.directStage ?? this.directStage;
      const content = typedBase.render(view, primaryKeys, copies, direct);
      // Keep appended host sections and their individual provenance; rebuild
      // only the typed section from the same selected values as its mappings.
      const replacement = renderPromptBlocks([{ key: typedSection.key, content,
        historyPrefixV2: typedBase.renderWorkSplit?.(view, primaryKeys, copies, direct),
        contextNeeds: typedBase.assembly.needs, contextSources: [...typedBase.assembly.sources, ...workingSetSources,
          ...(combineFrame ? this.runtimeStepFrameSources : [])] }]);
      const sections = this.runtimeContextBase.promptSections!.sections.map(section => section === typedSection
        ? replacement.promptSections.sections[0]! : section);
      blocks[0] = { key: "runtime.base", content: sections.map(section => section.content).join("\n"), sections };
    }
    if (this.decisionContextProtocol !== undefined) blocks.push({
      key: "runtime.decision-context-protocol", stability: "stable",
      content: ['<runtime_decision_context_protocol source="server">', this.decisionContextProtocol,
        '</runtime_decision_context_protocol>'].join("\n"),
    });
    if (hasFixedDecisionGuidance) blocks.push({
      key: "runtime.current-decision-guidance", stability: "stable", content: CURRENT_DECISION_VIEW_INSTRUCTION,
    });
    if (combineWorkingSet) blocks.push({
      key: "runtime.working-set-guidance", stability: "stable", content: DECISION_WORKING_SET_INSTRUCTION,
    });
    if (this.skillInstructions.length > 0) blocks.push({
      key: "runtime.skills",
      content: ['<active_skill_instructions source="server" encoding="json">',
        promptJson(this.skillInstructions), '</active_skill_instructions>'].join("\n"),
      stableContent: ['<active_skill_instructions source="server" encoding="json">',
        promptJson(this.skillInstructions.map(({ name, bodySha256, body }) => ({ name, bodySha256, body }))),
        '</active_skill_instructions>'].join("\n"),
      dynamicContent: ['<active_skill_identities source="server" encoding="json">',
        promptJson(this.skillInstructions.map(({ body: _body, ...identity }) => identity)),
        '</active_skill_identities>'].join("\n"),
    });
    if (dynamicSegments.length > 0) blocks.push({ key: "runtime.state", content: dynamicSegments.join("\n"),
      contextSources: combine ? combineFrame ? [] : this.runtimeStepFrameSources : runtimeSources });
    if (this.domainContextProjection !== undefined || this.domainContextStatus === "unavailable") blocks.push({
      key: "runtime.domain-context",
      content: this.domainContextProjection === undefined
        ? `<runtime_domain_context source="${escapeXmlAttribute(this.domainContextExtensionId ?? "unknown")}" status="unavailable">The current domain context could not be loaded. Use committed Run facts and preserve unknowns; do not assume prior domain state is current.</runtime_domain_context>`
        : `<runtime_domain_context source="${escapeXmlAttribute(this.domainContextProjection.extensionId)}" revision="${escapeXmlAttribute(this.domainContextProjection.revision)}" status="${this.domainContextStatus}" encoding="escaped-text">\n${this.domainContextStatus === "stale" ? "The host update is stale. Reconcile it against committed Runtime receipts before relying on affected state.\n" : ""}${(proposal?.domainContent ?? this.domainCarrier ?? this.domainContextProjection.content).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026")}\n</runtime_domain_context>`,
      ...(this.domainContextProjection === undefined ? {} : {
        contextSources: this.domainContextProjection.sources,
        contextNeeds: this.domainContextProjection.needs,
      }),
    });
    const { content, promptSections } = renderPromptBlocks(blocks);
    const skillBodySection = promptSections.sections.find(section => section.key === "runtime.skills.body");
    if (skillBodySection) bindContextSources(skillBodySection, this.skillInstructions.map(skill => ({
      id: `skill:${skill.activation.skillId}`, sourceId: skill.activation.skillId, version: skill.bodySha256,
      scope: JSON.stringify(skill.activation), precision: "exact", kind: "skill_body", selection: "current_skill_body",
    })));
    const snapshot: RuntimeContextSnapshot = {
      ...this.runtimeContextBase,
      id,
      phase: this.runtimeContextBase.phase,
      content,
      promptSections,
      ...(this.previousSnapshotId === undefined ? {} : { supersedesId: this.previousSnapshotId }),
    };
    if (proposal !== undefined) return snapshot;
    this.snapshot = snapshot;
    this.previousSnapshotId = id;
    return this.snapshot;
  }

  private runtimePromptAugmentationIds(): readonly string[] {
    return [...this.runtimePromptAugmentations.keys()];
  }

  private refreshSkillInstructions(): void {
    const next = this.currentSkillInstructions?.() ?? [];
    const reloads = this.currentSkillReloads?.() ?? [];
    if (JSON.stringify(next) === JSON.stringify(this.skillInstructions) && JSON.stringify(reloads) === JSON.stringify(this.skillReloads)) return;
    this.skillInstructions = next;
    this.skillReloads = reloads;
    this.contextRevision += 1;
    this.invalidateSnapshot();
  }

  private skillInstructionDiagnostics(): readonly Record<string, unknown>[] {
    return this.skillInstructions.map(({ body, ...identity }) => ({ ...identity, characters: body.length,
      residency: "protected_runtime_context", contextEpoch: this.contextEpoch }));
  }

  private serializedWorkingSetWithExactEvidence(): string {
    const cached = this.workingSetPromptCache;
    if (cached && cached.source === this.workingSet && cached.actionDecisionOffered === this.actionDecisionOffered
      && cached.jsonReadState === this.policy.jsonReadState) return cached.serialized;
    const value = this.encodeWorkingSetWithExactEvidence();
    const serialized = JSON.stringify(value);
    this.workingSetPromptCache = { source: this.workingSet, actionDecisionOffered: this.actionDecisionOffered,
      jsonReadState: this.policy.jsonReadState, serialized };
    return serialized;
  }

  private encodeWorkingSetWithExactEvidence(): Record<string, unknown> {
    const { currentEvidence, jsonReadState, ...baseState } = this.workingSet === undefined ? {} : projectDecisionWorkingSetForPrompt(this.workingSet);
    const state = { ...baseState, ...(this.policy.jsonReadState && jsonReadState ? { jsonReadState } : {}) };
    const instruction = [DECISION_WORKING_SET_INSTRUCTION,
      ...(this.actionDecisionOffered || this.workingSet?.currentDecision ? [ACTION_DECISION_INSTRUCTION] : [])].join("\n");
    if (!currentEvidence?.length) return { instruction, ...state };
    // Share exact values within this block, using the same lossless encoding
    // as Assessment. No pruning markers, truncation, or semantic summarizer.
    const projected = projectEvidenceContext({ evidence: { toolCalls: currentEvidence } });
    return { instruction, ...state,
      currentEvidence: { instruction: EVIDENCE_CONTEXT_ENCODING_INSTRUCTION, ...projected.view },
      evidenceEncoding: projected.diagnostics };
  }

  private invalidateSnapshot(): void {
    this.snapshot = undefined;
  }

  private largeToolResultProjectionCharacters(): number {
    return this.promptProjectionPolicy?.largeToolResultProjectionCharacters
      ?? this.policy.largeToolResultProjectionCharacters;
  }

  private largeToolResultPreviewCharacters(): number {
    const projection = this.largeToolResultProjectionCharacters();
    const preview = this.promptProjectionPolicy?.largeToolResultPreviewCharacters
      ?? this.policy.largeToolResultPreviewCharacters;
    return Math.min(preview, projection);
  }
}

function isExplicitContentRead(message: ModelMessage | undefined): boolean {
  if (message?.role !== "tool" || message.isError) return false;
  const value = parseJsonRecord(message.content);
  if (["computer_read_file", "computer_read_json"].includes(message.name ?? "") && value?.schema === "agentloop.jsonRead/v1") {
    return Array.isArray(value.queries) && value.queries.some(query => {
      const entry = recordValue(query);
      return entry !== undefined && (Object.hasOwn(entry, "value") || Object.hasOwn(entry, "values"));
    });
  }
  if (message.name === "read_result" && value?.schema === "agentloop.resultRead/v1") {
    return typeof value.content === "string" || Object.hasOwn(value, "value");
  }
  return message.name === "computer_read_file" && (typeof value?.content === "string"
    || Array.isArray(value?.ranges) && value.ranges.some(range => typeof recordValue(range)?.content === "string"));
}

export function estimateTextTokens(value: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const character of value) {
    if (character.codePointAt(0)! <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii));
}

function resolvePolicy(model: ModelAdapter, input: ContextPolicy | undefined): ResolvedContextPolicy {
  if (input?.budgetStrategy !== undefined && !["legacy", "headroom-v1"].includes(input.budgetStrategy)) throw new TypeError("Invalid context budget strategy");
  const contextWindowTokens = model.limits.contextWindowTokens;
  const requestedReserve = input?.outputReserveTokens ?? Math.max(16_384, model.limits.maxOutputTokens);
  const outputReserveTokens = input?.budgetStrategy === "headroom-v1"
    ? Math.max(requestedReserve, model.limits.maxOutputTokens)
    : Math.min(requestedReserve, Math.floor(contextWindowTokens * 0.5));
  const safetyMarginTokens = input?.budgetStrategy === "headroom-v1"
    ? Math.max(input.safetyMarginTokens ?? 0, defaultInputSafetyMarginTokens(contextWindowTokens))
    : input?.safetyMarginTokens ?? defaultInputSafetyMarginTokens(contextWindowTokens);
  const usable = contextWindowTokens - outputReserveTokens - safetyMarginTokens;
  if (usable < 2_000) throw new TypeError("Model limits leave fewer than 2000 usable input tokens");
  const proactiveCompactionTokens = Math.min(input?.proactiveCompactionTokens ?? usable, usable);
  const deferProactiveCompactionForArtifactEvidence = input?.deferProactiveCompactionForArtifactEvidence ?? true;
  const preserveRecentTokens = input?.preserveRecentTokens
    ?? Math.min(20_000, Math.max(2_000, Math.floor(usable * 0.25)));
  const pruneProtectTokens = input?.pruneProtectTokens ?? preserveRecentTokens;
  const summaryMaxOutputTokens = input?.summaryMaxOutputTokens
    ?? Math.min(8_192, model.limits.maxOutputTokens);
  const summaryTargetTokens = Math.max(1_000, Math.min(2_000, Math.floor(usable * 0.2)));
  const summaryToolResultCharacters = input?.summaryToolResultCharacters ?? 2_000;
  const largeToolResultProjectionCharacters = input?.largeToolResultProjectionCharacters ?? 16_000;
  const largeToolResultPreviewCharacters = input?.largeToolResultPreviewCharacters ?? 2_000;
  for (const [name, value] of Object.entries({
    outputReserveTokens,
    safetyMarginTokens,
    proactiveCompactionTokens,
    preserveRecentTokens,
    pruneProtectTokens,
    summaryMaxOutputTokens,
    summaryTargetTokens,
    summaryToolResultCharacters,
    largeToolResultProjectionCharacters,
    largeToolResultPreviewCharacters,
  })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer`);
  }
  if (largeToolResultPreviewCharacters > largeToolResultProjectionCharacters) {
    throw new TypeError("largeToolResultPreviewCharacters must not exceed largeToolResultProjectionCharacters");
  }
  return {
    contextWindowTokens,
    jsonReadState: input?.jsonReadState ?? true,
    lifecycleProjection: input?.lifecycleProjection ?? "current",
    budgetStrategy: input?.budgetStrategy ?? "legacy",
    executionHistoryProjection: input?.executionHistoryProjection ?? "current",
    outputReserveTokens,
    safetyMarginTokens,
    proactiveCompactionTokens,
    deferProactiveCompactionForArtifactEvidence,
    preserveRecentTokens,
    pruneProtectTokens,
    summaryMaxOutputTokens,
    summaryTargetTokens,
    summaryToolResultCharacters,
    largeToolResultProjectionCharacters,
    largeToolResultPreviewCharacters,
  };
}

function summaryUsableInput(model: ModelAdapter, invocation: ModelInvocation, safetyMargin: number): number {
  const budget = inputBudget(model.limits, invocation);
  return model.limits.contextWindowTokens - budget.outputReserveTokens - Math.max(safetyMargin, budget.safetyMarginTokens);
}

function estimateToolDefinitions(tools: readonly ModelToolDefinition[]): number {
  return estimateTextTokens(JSON.stringify(tools)) + tools.length * 8;
}

function estimateMessages(messages: readonly ModelMessage[]): number {
  return messages.reduce((total, message) => total + estimateMessage(message), 0);
}

function estimateMessage(message: ModelMessage): number {
  if (message.role === "assistant") {
    return 8 + estimateTextTokens(message.content) + estimateTextTokens(JSON.stringify(message.toolCalls ?? []));
  }
  return 8 + estimateTextTokens(message.content);
}

function recentProtectionStart(
  messages: readonly ModelMessage[],
  firstKeptMessageIndex: number,
  protectedTokens: number,
): number {
  let total = 0;
  for (let index = messages.length - 1; index >= firstKeptMessageIndex; index -= 1) {
    total += estimateMessage(messages[index]);
    if (total >= protectedTokens) return index;
  }
  return firstKeptMessageIndex;
}

function serializeCompactionGroups(messages: readonly ModelMessage[], toolResultLimit: number): string[] {
  const groups: ModelMessage[][] = [];
  for (const message of messages) {
    if (message.role === "tool" && groups.length > 0) groups[groups.length - 1].push(message);
    else groups.push([message]);
  }
  return groups.map((group) => group.map((message) => serializeForSummary(message, toolResultLimit)).join("\n"));
}

function serializeForSummary(message: ModelMessage, toolResultLimit: number): string {
  if (message.role === "user") return `[User]: ${truncateForSummary(message.content, 8_000)}`;
  if (message.role === "assistant") {
    const calls = (message.toolCalls ?? []).map((call) =>
      `${call.name}(${truncateForSummary(JSON.stringify(call.arguments), 2_000)}) [id=${call.id}]`
    );
    return [
      ...(message.historyProjection === undefined ? [] : [`[Historical assistant statements and failure provenance; not verified facts]: ${JSON.stringify(message.historyProjection)}`]),
      message.content ? `[Assistant]: ${truncateForSummary(message.content, 8_000)}` : "",
      calls.length === 0 ? "" : `[Assistant tool calls]: ${calls.join("; ")}`,
    ].filter(Boolean).join("\n");
  }
  if (message.name === "load_skill") {
    return `[Tool result load_skill id=${message.toolCallId}]: Exact Skill body omitted from compaction input; the summary cannot authorize it; current Runtime-protected instructions or a successful reload are required; sha256=${digest(message.content)}; characters=${message.content.length}`;
  }
  // The summarizer has no tools. Give it the same exact finite values as
  // execution, before considering a navigation-only evidence ledger.
  const commandView = projectCommandResult(parseJsonRecord(message.content), message.runtimeObservation ?? unknownObservation());
  if (commandView !== undefined) return `[Tool result ${message.name} id=${message.toolCallId}]: ${JSON.stringify(commandView)}`;
  if (message.content.length <= CONTENT_REFERENCE_WINDOW_CHARACTERS) {
    return `[Tool ${message.isError ? "error" : "result"} ${message.name} id=${message.toolCallId}]: ${message.content}`;
  }
  const structuredEvidence = preserveResultRef(
    structuredToolEvidenceProjection(message.content, message.runtimeObservation ?? unknownObservation()),
    message.content,
  );
  if (structuredEvidence !== undefined) {
    return `[Tool evidence receipt ${message.name} id=${message.toolCallId}]: ${preserveResultRef(structuredToolEvidenceLedger(message.content), message.content) ?? structuredEvidence}`;
  }
  const structuredResult = preserveResultRef(
    structuredToolResultProjection(message.name, message.content, message.runtimeObservation ?? unknownObservation()),
    message.content,
  );
  if (structuredResult !== undefined) {
    return `[Tool result ${message.name} id=${message.toolCallId}]: ${structuredResult}`;
  }
  return `[Tool ${message.isError ? "error" : "result"} ${message.name} id=${message.toolCallId}]: ${message.isError ? message.content : truncateForSummary(message.content, toolResultLimit)}`;
}

function chunkSerializedGroups(groups: readonly string[], maxTokens: number): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  for (const originalGroup of groups) {
    const originalTokens = estimateTextTokens(originalGroup);
    const pieces = originalTokens <= maxTokens ? [originalGroup] : splitSerializedGroup(originalGroup, maxTokens);
    for (const group of pieces) {
      if (current.length > 0 && estimateTextTokens([...current, group].join("\n\n")) > maxTokens) {
        chunks.push(current.join("\n\n"));
        current = [];
      }
      current.push(group);
    }
  }
  if (current.length > 0) chunks.push(current.join("\n\n"));
  return chunks.length === 0 ? ["[No conversation messages]"] : chunks;
}

/** Summarizer input is text, so a large closed exchange may span chunks without
 * breaking provider ToolCall protocol. Preserve every serialized character and
 * its group identity; never silently cut off the final receipts in an exchange.
 */
function splitSerializedGroup(value: string, maxTokens: number): string[] {
  const payloadBudget = maxTokens - 128;
  if (payloadBudget < 1) throw contextBudgetError("Compaction chunk leaves no continuation budget", { maxTokens });
  const sha256 = digest(value);
  const pieces: string[] = [];
  let start = 0;
  let content = "";
  let ascii = 0;
  let nonAscii = 0;
  const flush = () => {
    pieces.push(`[Serialized exchange sha256=${sha256}; characterOffset=${start}; returnedCharacters=${content.length}; totalCharacters=${value.length}]\n${content}`);
    start += content.length;
    content = "";
    ascii = 0;
    nonAscii = 0;
  };
  for (const character of value) {
    const isAscii = character.codePointAt(0)! <= 0x7f;
    if (content.length > 0 && Math.ceil((ascii + Number(isAscii)) / 4 + nonAscii + Number(!isAscii)) > payloadBudget) flush();
    content += character;
    if (isAscii) ascii += 1;
    else nonAscii += 1;
  }
  if (content.length > 0) flush();
  return pieces;
}

function truncateForSummary(value: string, maximum: number): string {
  if (value.length <= maximum) return value;
  return `${value.slice(0, maximum)}\n[truncated ${value.length - maximum} characters; sha256=${digest(value)}]`;
}

function structuredEvidenceRecord(message: Pick<Extract<ModelMessage, { role: "tool" }>,
  "toolCallId" | "name" | "content" | "runtimeObservation">): PrunedToolResult | undefined {
  const structuredEvidence = preserveResultRef(
    structuredToolEvidenceProjection(message.content, message.runtimeObservation ?? unknownObservation()), message.content);
  if (structuredEvidence === undefined) return;
  return { toolCallId: message.toolCallId, toolName: message.name, originalCharacters: message.content.length,
    sha256: digest(message.content), reason: "structured_evidence", structuredEvidence,
    resultRef: resultRefFromContent(message.content) };
}

function prunedToolMarker(record: PrunedToolResult): string {
  const ref = record.resultRef === undefined
    ? undefined
    : `Runtime result remains exactly readable with read_result({resultId:${JSON.stringify(record.resultRef.resultId)}, pointer?, offset?, limit?}); no path or hash is required.`;
  if (record.structuredEvidence !== undefined) {
    const label = record.reason === "structured_tool_result"
      ? "structured projection"
      : "structured evidence";
    return [
      record.structuredEvidence,
      ...(ref === undefined ? [] : [ref]),
      `[Tool result projected as ${label}; tool=${record.toolName}; toolCallId=${record.toolCallId}; originalCharacters=${record.originalCharacters}; sha256=${record.sha256}; canonical event retained]`,
    ].join("\n\n");
  }
  const marker = record.reason === "large_tool_result"
    ? `[Large tool result projected for model context; tool=${record.toolName}; toolCallId=${record.toolCallId}; originalCharacters=${record.originalCharacters}; previewCharacters=${record.previewCharacters ?? 0}; sha256=${record.sha256}; canonical event retained]`
    : `[Old tool result removed from model projection; tool=${record.toolName}; toolCallId=${record.toolCallId}; originalCharacters=${record.originalCharacters}; sha256=${record.sha256}; canonical event retained]`;
  return [record.preview, ref, marker].filter((value) => value !== undefined).join("\n\n");
}

/** Preserve whole field keys. Catalog omission is independent of stored input coverage. */
function extractionTableView(value: Record<string, unknown>) {
  if (value.schema !== "agentloop.visibleTableExtraction/v1") return undefined;
  const artifact = recordValue(value.artifact), manifest = recordValue(artifact?.manifest);
  if (manifest?.schema !== "agentloop.tableExtractionArtifactManifest/v1" || !Array.isArray(manifest.tables)) return undefined;
  let remaining = 10_000;
  const tables: Record<string, unknown>[] = [];
  for (const entry of manifest.tables) {
    const table = recordValue(entry);
    if (!table || !Array.isArray(table.fields)) break;
    const fields = table.fields.map(recordValue).map(f => ({ name: f?.name, nonEmptyCellCount: f?.nonEmptyCellCount,
      missingKeyCount: f?.missingKeyCount, distinctNonNullCount: f?.distinctNonNullCount, valueKinds: f?.valueKinds }));
    const examples = Array.isArray(table.sampleRecords) ? table.sampleRecords : [];
    const sparse = examples.find(example => {
      const values = recordValue(recordValue(example)?.values);
      return values && fields.some(field => typeof field.name === "string" && !Object.hasOwn(values, field.name));
    });
    const samples = sparse && sparse !== examples[0] ? [examples[0], sparse] : examples.slice(0, 2);
    const info = { tableId: table.tableId, sheet: table.sheetName, range: table.sourceRange,
      records: table.recordCount, truncated: table.truncated, recordsPointer: table.recordsPointer,
      columnsPointer: table.columnsPointer, fields, sampleRecords: samples, omittedManifestFields: 0 };
    while (samples.length && JSON.stringify(info).length > remaining) samples.pop();
    while (fields.length && JSON.stringify(info).length > remaining) { fields.pop(); info.omittedManifestFields++; }
    const size = JSON.stringify(info).length;
    if (size > remaining) break;
    remaining -= size;
    tables.push(info);
  }
  return { path: artifact?.path, sha256: artifact?.sha256, totalTables: manifest.totalTables,
    catalogComplete: tables.length === manifest.totalTables, manifestTruncated: manifest.truncated,
    recordValuesPointer: "/values", tables };
}

function structuredToolEvidenceProjection(content: string, identity: RuntimeObservation): string | undefined {
  const value = parseJsonRecord(content);
  if (value === undefined) return undefined;
  if (value.schema === "agentloop.mcpToolResult/v1") {
    // MCP payloads may be action receipts, definitions or diagnostics, not
    // just evidence facts. Preserve the protocol payload once, removing only
    // exact duplicate text encodings. Canonical Results stay unchanged.
    const raw = recordValue(value.raw);
    if (raw === undefined) return undefined;
    const { structuredContent, content: blocks, isError, ...metadata } = raw;
    const encoded = structuredContent === undefined ? undefined : JSON.stringify(structuredContent);
    const retained = Array.isArray(blocks) ? blocks.filter(block => {
      const item = recordValue(block);
      return encoded === undefined || item?.type !== "text" || item.text !== encoded;
    }) : blocks;
    return JSON.stringify(omitUndefinedDeep({
      schema: "agentloop.contextMcpToolResult/v1", serverKey: value.serverKey, toolName: value.toolName,
      isError: value.isError === true || isError === true,
      structuredContent, content: retained, metadata,
      evidenceReceipt: value.evidenceReceipt,
    }));
  }
  const commandView = projectCommandResult(value, identity);
  if (commandView !== undefined) return JSON.stringify(commandView);
  if (value.schema === "agentloop.contextCommandResult/v1") return undefined;
  // Neutral table receipts preserve the bounded observed data plus scoped coverage.
  // Runtime ResultRef is attached separately; resultArtifact never replaces that identity.
  if (value.schema === "agentloop.tableInspection/v1" || value.schema === "agentloop.tableComputation/v1") {
    return JSON.stringify(omitUndefinedDeep({
      schema: "agentloop.contextTableObservation/v1", sourceSchema: value.schema,
      source: value.source, tables: value.tables, tableCount: value.tableCount,
      results: value.results, coverage: value.coverage, resultArtifact: value.resultArtifact,
      nextRead: value.nextRead, caveats: value.caveats,
      evidenceReceipt: (() => {
        const receipt = recordValue(value.evidenceReceipt);
        return receipt === undefined ? undefined : { schema: receipt.schema, sourceType: receipt.sourceType,
          receiptId: receipt.receiptId, evidenceKinds: receipt.evidenceKinds };
      })(),
      instruction: "Use observed structure/values directly. Coverage describes selected stored inputs, processing and returned items separately; it does not prove a business conclusion. Copy nextRead for catalog paging. Read omitted computation output from resultArtifact with computer_read_file, or this committed envelope through read_result using resultId.",
    }));
  }
  const receipt = recordValue(value.evidenceReceipt);
  if (receipt === undefined) return undefined;
  const sourceRefs = Array.isArray(receipt.sourceRefs) ? receipt.sourceRefs : [];
  const facts = Array.isArray(receipt.facts) ? receipt.facts : [];
  // A receipt naming a verified value outside itself is provenance, not a
  // substitute for the exact observation. Keep the native Result once.
  if (identity.integrity === "verified" && identity.selections?.some(selection =>
    selection.role === "value" && facts.some(fact => recordValue(fact)?.contentPointer === selection.pointer))) {
    const { runtimeObservation, toolReceipt, ...observation } = value;
    return JSON.stringify(observation);
  }
  const sourceType = stringValue(receipt.sourceType);
  const sourceSchema = stringValue(value.sourceSchema) ?? stringValue(value.schema);
  const sourceRefLimit = sourceRefProjectionLimit(sourceType, sourceSchema);
  // The reader admits a whole window. A second cap here hid committed
  // chunks and introduced a synthetic prefix in Result selector paths.
  if (sourceSchema === "agentloop.uploadedSourceRead/v1" && sourceType === "uploaded_source") {
    const { runtimeObservation, toolReceipt, ...window } = value;
    return JSON.stringify(window);
  }
  const analysisResultRef = tableAggregationResultRefProjection(value.resultRef);
  const contentLocation = commandOutputContentLocationProjection(value);
  const sourceContent = sourceSchema === "agentloop.webFetch/v1" && value.binary !== true && typeof value.content === "string"
    ? {
      text: value.content.slice(0, CONTENT_REFERENCE_WINDOW_CHARACTERS),
      characterOffset: 0,
      returnedCharacters: Math.min(value.content.length, CONTENT_REFERENCE_WINDOW_CHARACTERS),
      totalCharacters: value.content.length,
      complete: value.content.length <= CONTENT_REFERENCE_WINDOW_CHARACTERS && value.truncated !== true,
      decoding: recordValue(value.decoding),
    }
    : undefined;
  const projection = {
    schema: "agentloop.contextEvidenceProjection/v1",
    sourceSchema,
    tableInput: extractionTableView(value),
    requested: numberValue(value.requested),
    returned: numberValue(value.returned),
    truncated: booleanValue(value.truncated),
    maxTotalCharacters: numberValue(value.maxTotalCharacters),
    analysisResultRef,
    contentLocation,
    sourceContent,
    contentSummary: recordValue(value.contentSummary),
    outputReferences: commandOutputReferences(value),
    evidenceReceipt: {
      schema: stringValue(receipt.schema),
      sourceType,
      receiptId: stringValue(receipt.receiptId),
      sourceRefCount: sourceRefs.length,
      factCount: facts.length,
      sourceRefs: sourceRefLimit <= 0 ? undefined : sourceRefs.slice(0, sourceRefLimit).map(compactEvidenceSourceRef),
      facts: facts.slice(0, 24).map(compactEvidenceFactForProjection),
      deliveryFacts: compactDeliveryFactsForContext(receipt.deliveryFacts),
      caveats: compactArray(receipt.caveats, 20),
      evidenceKinds: recordValue(receipt.evidenceKinds),
    },
    instruction: sourceContent !== undefined
      ? "sourceContent.text is the actual fetched source window, not a search snippet. Ground factual claims only in readable text in this window or a committed content-reference read; titles, URLs, navigation, and metadata alone do not establish the requested facts. Do not fill absent or contradictory facts from memory or a prior rejected draft. If complete is true, use this text directly without rereading it. Otherwise read omitted content from contentLocation.path using computer_read_file with select.kind=characters or json. Copy nextRead to continue; do not refetch."
      : contentLocation !== undefined
      ? CONTENT_REFERENCE_READ_INSTRUCTION
      : analysisResultRef !== undefined
      ? "This is a durable deterministic analysis result. Use computer_read_file select.kind=json with queries selecting resultPointer or groupsPointer; itemOffset/itemCount page arrays. Do not infer omitted groups."
      : "Use these structured facts and sourceRefs. Reread explicit paths/ranges only when exact omitted text is required.",
  };
  return JSON.stringify(omitUndefinedDeep(projection));
}

function commandOutputContentLocationProjection(value: Record<string, unknown>): unknown {
  const location = recordValue(value.contentLocation);
  const stdoutRef = recordValue(value.stdoutRef);
  const stderrRef = recordValue(value.stderrRef);
  const source = location ?? stdoutRef ?? stderrRef;
  if (source === undefined) return undefined;
  const path = stringValue(source.path);
  const sha256 = stringValue(source.sha256);
  if (path === undefined || sha256 === undefined) return undefined;
  return omitUndefinedDeep({
    kind: stringValue(source.kind) ?? "content_addressed",
    stream: stringValue(source.stream),
    path,
    sha256,
    bytes: numberValue(source.bytes),
    characters: numberValue(source.characters),
    previewCharacters: numberValue(source.previewCharacters),
    format: stringValue(source.format),
  });
}

function commandOutputReferences(value: Record<string, unknown>): unknown {
  return omitUndefinedDeep({
    stdout: commandOutputContentLocationProjection({ contentLocation: value.stdoutRef }),
    stderr: commandOutputContentLocationProjection({ contentLocation: value.stderrRef }),
  });
}

function isBoundedReferenceWindow(message: ModelMessage | undefined): boolean {
  if (message?.role !== "tool" || message.isError) return false;
  const value = parseJsonRecord(message.content);
  if (message.name === "computer_read_file") {
    // A requested workspace line window is an observation just like a Result
    // or content-reference window. Its bounded body remains usable within
    // the recent protection budget, including after a complementary call.
    if (typeof value?.content === "string") {
      return value.content.length <= CONTENT_REFERENCE_WINDOW_CHARACTERS;
    }
    if (Array.isArray(value?.ranges)) {
      const contents = value.ranges.map((range) => recordValue(range)?.content);
      return contents.length > 0 && contents.every((content) => typeof content === "string")
        && contents.reduce<number>((total, content) => total + (content as string).length, 0) <= CONTENT_REFERENCE_WINDOW_CHARACTERS;
    }
  }
  if (message.name === "read_result" && value?.schema === "agentloop.resultRead/v1") {
    if (typeof value.content === "string") return value.content.length <= CONTENT_REFERENCE_WINDOW_CHARACTERS;
    if (!("value" in value)) return false;
    return JSON.stringify(value.value).length <= CONTENT_REFERENCE_WINDOW_CHARACTERS;
  }
  return ["computer_read_file", "computer_read_json"].includes(message.name ?? "") && value?.schema === "agentloop.jsonRead/v1"
    && Array.isArray(value.queries) && value.queries.length > 0
    && message.content.length <= CONTENT_REFERENCE_WINDOW_CHARACTERS;
}

function contentReferenceWorkingSet(messages: readonly ModelMessage[]): {
  readonly coverage: readonly ContentReferenceCoverage[];
  readonly retainedToolCallIds: Set<string>;
} {
  const grouped = new Map<string, ContentReferenceWindow[]>();
  for (let index = 0; index < messages.length; index += 1) {
    const window = contentReferenceWindow(messages[index], index);
    if (window === undefined) continue;
    const key = `${window.path}\u0000${window.sha256}`;
    const windows = grouped.get(key) ?? [];
    windows.push(window);
    grouped.set(key, windows);
  }
  const groups = [...grouped.values()];
  const coverage = groups
    .map((items) => {
      const latest = items.at(-1)!;
      const coveredCharacterRanges = mergeCharacterRanges(items.map((window) => ({ start: window.start, end: window.end })));
      return {
        path: latest.path,
        sha256: latest.sha256,
        characters: latest.characters,
        coveredCharacterRanges,
        complete: coveredCharacterRanges.length === 1
          && coveredCharacterRanges[0]!.start === 0
          && coveredCharacterRanges[0]!.end >= latest.characters,
        lastMessageIndex: latest.messageIndex,
        windows: items,
      };
    })
    .sort((left, right) => left.lastMessageIndex - right.lastMessageIndex);
  const retainedToolCallIds = new Set<string>();
  let remainingCharacters = CONTENT_REFERENCE_WINDOW_CHARACTERS;
  for (const reference of [...coverage].reverse()) {
    if (remainingCharacters === 0) break;
    const retained = retainedReferenceWindows(reference.windows, remainingCharacters);
    for (const toolCallId of retained) retainedToolCallIds.add(toolCallId);
    remainingCharacters -= retainedReferenceWindowCharacters(reference.windows, retained);
  }
  return {
    coverage: coverage.slice(-8).map(({ lastMessageIndex: _lastMessageIndex, windows: _windows, ...entry }) => entry),
    retainedToolCallIds,
  };
}

function contentReferenceWindow(message: ModelMessage | undefined, messageIndex: number): ContentReferenceWindow | undefined {
  if (message?.role !== "tool" || message.isError || message.name !== "computer_read_file") return undefined;
  const value = parseJsonRecord(message.content);
  if (value?.schema !== "agentloop.contentReferenceRead/v1") return undefined;
  const location = recordValue(value.contentLocation);
  const path = stringValue(location?.path);
  const sha256 = stringValue(location?.sha256);
  const characters = numberValue(location?.characters);
  const start = numberValue(value.characterOffset);
  const returnedCharacters = numberValue(value.returnedCharacters);
  if (path === undefined || sha256 === undefined || characters === undefined || start === undefined || returnedCharacters === undefined) return undefined;
  const end = start + returnedCharacters;
  if (!Number.isSafeInteger(end) || start < 0 || end > characters) return undefined;
  return { toolCallId: message.toolCallId, messageIndex, path, sha256, characters, start, end };
}

function retainedReferenceWindows(windows: readonly ContentReferenceWindow[], characterBudget: number): Set<string> {
  const retained = new Set<string>();
  const ranges: Array<{ start: number; end: number }> = [];
  let retainedCharacters = 0;
  for (const window of [...windows].sort((left, right) => left.start - right.start || right.end - left.end || left.messageIndex - right.messageIndex)) {
    const before = coveredCharacterCount(ranges);
    const nextRanges = mergeCharacterRanges([...ranges, { start: window.start, end: window.end }]);
    if (coveredCharacterCount(nextRanges) === before) continue;
    const windowCharacters = window.end - window.start;
    if (retainedCharacters + windowCharacters > characterBudget) continue;
    retained.add(window.toolCallId);
    retainedCharacters += windowCharacters;
    ranges.splice(0, ranges.length, ...nextRanges);
  }
  return retained;
}

function retainedReferenceWindowCharacters(
  windows: readonly ContentReferenceWindow[],
  retainedToolCallIds: ReadonlySet<string>,
): number {
  return windows
    .filter((window) => retainedToolCallIds.has(window.toolCallId))
    .reduce((total, window) => total + window.end - window.start, 0);
}

function mergeCharacterRanges(ranges: readonly Readonly<{ start: number; end: number }>[]): Array<{ start: number; end: number }> {
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of [...ranges].filter((range) => range.end > range.start).sort((left, right) => left.start - right.start || left.end - right.end)) {
    const previous = merged.at(-1);
    if (previous === undefined || range.start > previous.end) {
      merged.push({ start: range.start, end: range.end });
      continue;
    }
    previous.end = Math.max(previous.end, range.end);
  }
  return merged;
}

function coveredCharacterCount(ranges: readonly Readonly<{ start: number; end: number }>[]): number {
  return ranges.reduce((total, range) => total + range.end - range.start, 0);
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

const SOURCE_FACT_TEXT_PREVIEW_PROJECTION_LIMIT = 1_200;

function structuredToolResultProjection(toolName: string, content: string, identity: RuntimeObservation): string | undefined {
  const value = parseJsonRecord(content);
  if (value === undefined) return undefined;
  const commandView = projectCommandResult(value, identity);
  if (commandView !== undefined) return JSON.stringify(commandView);
  const stdoutRecord = parseJsonRecord(value.stdout);
  if (stdoutRecord !== undefined && stringValue(stdoutRecord.schema) === "agentloop.artifactAcceptance/v1") {
    return artifactAcceptanceProjection(stdoutRecord);
  }
  const artifactReceipt = recordValue(value.artifactReceipt);
  if (artifactReceipt !== undefined) {
    return artifactReceiptProjection(artifactReceipt, stringValue(value.schema), toolName);
  }
  if (recordValue(value.evidenceReceipt) !== undefined) return undefined;
  const schema = stringValue(value.schema);
  if (toolName === "computer_read_file" && schema !== "agentloop.jsonRead/v1" && stringValue(value.revisionId) !== undefined) {
    return JSON.stringify(omitUndefinedDeep({
      schema: "agentloop.contextFileRead/v1",
      path: value.resolvedPath ?? value.requestedPath ?? value.path,
      revisionId: value.revisionId,
      bytes: value.bytes,
      truncated: value.truncated,
      offset: value.offset,
      limit: value.limit,
      totalLines: value.totalLines,
      nextOffset: value.nextOffset,
      nextRead: value.nextRead,
      ranges: Array.isArray(value.ranges) ? value.ranges.map((range) => {
        const item = recordValue(range);
        return item === undefined ? undefined : {
          offset: item.offset,
          limit: item.limit,
          startLine: item.startLine,
          endLine: item.endLine,
          truncated: item.truncated,
          nextOffset: item.nextOffset,
        };
      }) : undefined,
      instruction: "This is a direct workspace-file read. Use revisionId only as baseRevisionId when patching the same path. It is not a hash. For omitted file details, request a smaller line window with computer_read_file; do not use a content-reference character window.",
    }));
  }
  const contentLocation = commandOutputContentLocationProjection(value);
  if (contentLocation !== undefined) {
    return JSON.stringify(omitUndefinedDeep({
      schema: "agentloop.contextContentReference/v1",
      sourceSchema: schema,
      contentLocation,
      outputReferences: commandOutputReferences(value),
      exitCode: value.exitCode,
      signal: value.signal,
      timedOut: value.timedOut,
      truncated: value.truncated,
      fileChanges: value.fileChanges,
      fileChangesTruncated: value.fileChangesTruncated,
      contentSummary: value.contentSummary,
      characterOffset: value.characterOffset,
      returnedCharacters: value.returnedCharacters,
      nextCharacterOffset: value.nextCharacterOffset,
      nextRead: value.nextRead,
      complete: value.complete,
      preview: typeof value.content === "string" ? value.content.slice(0, 800) : undefined,
      stdout: typeof value.stdout === "string" ? value.stdout.slice(0, 800) : undefined,
      stderr: typeof value.stderr === "string" ? value.stderr.slice(0, 800) : undefined,
      instruction: CONTENT_REFERENCE_READ_INSTRUCTION,
    }));
  }
  if (["computer_read_file", "computer_read_json"].includes(toolName) && schema === "agentloop.jsonRead/v1") {
    const queries = projectJsonReadQueries(value.queries, value);
    return JSON.stringify(omitUndefinedDeep({
      schema: "agentloop.contextJsonRead/v1",
      resultRef: resultRefProjection(value.resultRef),
      path: value.path, sha256: value.sha256, revisionId: value.revisionId,
      bytes: value.bytes, root: value.root,
      queries,
      caveats: value.caveats,
      valuesOmitted: queries?.some(query => query?.valueOmitted === true) ?? false,
      projection: value.projection,
      instruction: "Use retained values directly. For omitted stored values, copy query.continuation.result.calls into read_result; its pointer is a resultPointer in the Runtime result envelope. To continue or reread the source file, copy query.continuation.source.nextRead or source.calls into computer_read_file; those use sourcePointer plus the exact expectedSha256. Do not pass a sourcePointer to read_result, and do not treat a source read as Result access. A query with valueOmitted=true is not model-complete even when sourceComplete=true. Consume bound cross-step Results with read_result before use.",
    }));
  }
  if (schema === "agentloop.artifactAcceptance/v1") {
    return artifactAcceptanceProjection(value);
  }
  if (toolName === "computer_write_file") {
    return writtenArtifactProjection(value, toolName);
  }
  if (toolName === "visible_list_directory") return visibleListDirectoryProjection(value);
  return undefined;
}

function projectJsonReadQueries(queries: unknown, file: Record<string, any>): Array<Record<string, unknown> | undefined> | undefined {
  if (!Array.isArray(queries)) return undefined;
  const records = queries.map(recordValue);
  const retained = retainedJsonQueryValues(records);
  return records.map((record, index) => record === undefined ? undefined : {
    ...projectJsonQueryNavigation(file, record, ((Object.hasOwn(record, "value") || Object.hasOwn(record, "values")) && !retained.has(index)) || record.valueOmitted === true),
    readState: jsonQueryReadState({ ...record, valueOmitted: !retained.has(index) || record.valueOmitted === true }),
    ...(Object.hasOwn(record, "value") || Object.hasOwn(record, "values") ? {
      value: retained.has(index) ? record.value : undefined,
      values: retained.has(index) ? record.values : undefined,
      valueOmitted: !retained.has(index) || record.valueOmitted === true,
    } : {}),
  });
}

function hasArtifactEvidenceBoundary(
  canonicalMessages: readonly ModelMessage[],
  firstKeptMessageIndex: number,
): boolean {
  for (let index = canonicalMessages.length - 1; index >= firstKeptMessageIndex; index -= 1) {
    const message = canonicalMessages[index];
    if (message.role !== "tool" || message.isError) continue;
    const value = parseJsonRecord(message.content);
    if (value === undefined) continue;
    if (recordValue(value.artifactReceipt) !== undefined) return true;
    const schema = stringValue(value.schema);
    if (schema === "agentloop.artifactAcceptance/v1") {
      return true;
    }
    if (
      message.name === "computer_write_file"
      && stringValue(value.path) !== undefined
      && stringValue(value.sha256) !== undefined
    ) {
      return true;
    }
  }
  return false;
}

function hasUnprunedLoadedSkillResult(
  canonicalMessages: readonly ModelMessage[],
  firstKeptMessageIndex: number,
  prunedToolResults: ReadonlyMap<string, PrunedToolResult>,
): boolean {
  for (let index = canonicalMessages.length - 1; index >= firstKeptMessageIndex; index -= 1) {
    const message = canonicalMessages[index];
    if (message.role !== "tool" || message.name !== "load_skill" || message.isError) continue;
    if (prunedToolResults.has(message.toolCallId)) continue;
    return true;
  }
  return false;
}

function artifactReceiptProjection(
  receipt: Record<string, unknown>,
  sourceSchema: string | undefined,
  resultToolName: string,
): string | undefined {
  if (stringValue(receipt.schema) !== ARTIFACT_RECEIPT_SCHEMA) return undefined;
  const artifact = recordValue(receipt.artifact);
  if (artifact === undefined) return undefined;
  const inspection = recordValue(receipt.inspection);
  const sourceTool = stringValue(receipt.sourceTool) ?? resultToolName;
  const artifactPath = stringValue(artifact.path);
  const writeContinuity = sourceTool === "computer_write_file" && artifactPath !== undefined
    ? committedWriteContinuity(sourceTool, artifactPath)
    : undefined;
  const projection = {
    schema: CONTEXT_ARTIFACT_PROJECTION_SCHEMA,
    sourceSchema,
    artifactReceipt: {
      schema: stringValue(receipt.schema),
      receiptId: stringValue(receipt.receiptId),
      sourceTool,
      artifact: compactArtifactReceiptArtifact(artifact),
      inspection: inspection === undefined ? undefined : compactArtifactReceiptInspection(inspection),
      evidenceKinds: recordValue(receipt.evidenceKinds),
      canonicalEvidence: recordValue(receipt.canonicalEvidence),
    },
    actionContinuity: writeContinuity,
    instruction: writeContinuity === undefined
      ? "Use this artifact receipt for generated file facts. Treat the path as evidence, not as permission to reread the same artifact; if acceptance is still missing, verify the artifact instead."
      : committedWriteInstruction,
  };
  return JSON.stringify(omitUndefinedDeep(projection));
}

function compactArtifactReceiptArtifact(artifact: Record<string, unknown>): unknown {
  return omitUndefinedDeep({
    path: stringValue(artifact.path),
    artifactKind: stringValue(artifact.artifactKind),
    renderMode: stringValue(artifact.renderMode),
    acceptanceProfile: stringValue(artifact.acceptanceProfile),
    pageCount: numberValue(artifact.pageCount),
    bytes: numberValue(artifact.bytes),
    characters: numberValue(artifact.characters),
    totalLines: numberValue(artifact.totalLines),
    sha256: stringValue(artifact.sha256),
    specSha256: stringValue(artifact.specSha256),
  });
}

function compactArtifactReceiptInspection(inspection: Record<string, unknown>): unknown {
  return omitUndefinedDeep({
    sha256: stringValue(inspection.sha256),
    characters: numberValue(inspection.characters),
    totalLines: numberValue(inspection.totalLines),
    outline: compactArray(inspection.outline, 12),
    outlineTruncated: booleanValue(inspection.outlineTruncated),
    sampleRangeCount: numberValue(inspection.sampleRangeCount),
  });
}

const committedWriteInstruction = "This receipt is the committed result of the matching computer_write_file call in the current Run. The file was created or updated by that call; it is not a replay or an unknown pre-existing file. Inspection samples may be omitted to control model-context size; the matching historical call retains its original arguments. Continue from this committed write and execute or verify it as appropriate; do not recreate, rename, reread, or probe the path solely because content is omitted.";

function committedWriteContinuity(sourceTool: string, artifactPath: string): Record<string, unknown> {
  return {
    scope: "current_run",
    state: "committed",
    relationship: "result_of_matching_tool_call",
    sourceTool,
    artifactPath,
    contentState: "retained_in_matching_tool_call",
  };
}

function writtenArtifactProjection(value: Record<string, unknown>, toolName: string): string | undefined {
  const path = stringValue(value.path);
  const sha256 = stringValue(value.sha256);
  if (path === undefined || sha256 === undefined) return undefined;
  const inspection = recordValue(value.inspection);
  const projection = {
    schema: CONTEXT_ARTIFACT_PROJECTION_SCHEMA,
    sourceTool: toolName,
    artifact: {
      path,
      bytes: numberValue(value.bytes),
      characters: numberValue(value.characters),
      totalLines: numberValue(value.totalLines),
      sha256,
    },
    inspection: inspection === undefined ? undefined : {
      sha256: stringValue(inspection.sha256),
      characters: numberValue(inspection.characters),
      totalLines: numberValue(inspection.totalLines),
      outline: compactArray(inspection.outline, 12),
      outlineTruncated: booleanValue(inspection.outlineTruncated),
      sampleRangeCount: Array.isArray(inspection.sampleRanges) ? inspection.sampleRanges.length : undefined,
    },
    actionContinuity: committedWriteContinuity(toolName, path),
    instruction: committedWriteInstruction,
  };
  return JSON.stringify(omitUndefinedDeep(projection));
}

function artifactAcceptanceProjection(value: Record<string, unknown>): string | undefined {
  const artifact = recordValue(value.artifact) ?? artifactRecordFromString(value.artifact);
  if (artifact === undefined) return undefined;
  const checks = Array.isArray(value.checks) ? value.checks : [];
  const projection = {
    schema: "agentloop.contextArtifactAcceptanceProjection/v1",
    sourceSchema: stringValue(value.schema),
    artifact: {
      path: stringValue(artifact.path),
      requestedPath: stringValue(artifact.requestedPath),
      resolvedPath: stringValue(artifact.resolvedPath),
      bytes: numberValue(artifact.bytes),
      sha256: stringValue(artifact.sha256),
      kind: stringValue(artifact.kind),
      profileId: stringValue(artifact.profileId),
      inspectionTruncated: booleanValue(artifact.inspectionTruncated),
    },
    verdict: stringValue(value.verdict),
    evidenceKinds: artifactAcceptanceEvidenceKindsProjection(value),
    checks: checks.slice(0, 24).map(compactArtifactAcceptanceCheck),
    caveats: compactArray(value.caveats, 12),
    requestedChecks: compactArray(value.requestedChecks, 12),
    instruction: "Use this acceptance receipt for artifact status and caveats. When required artifact evidence is satisfied, do not reread files only to restate receipt facts. Do not infer skipped checks as passed; request the missing capability only when strict validation is required.",
  };
  return JSON.stringify(omitUndefinedDeep(projection));
}

function artifactAcceptanceEvidenceKindsProjection(value: Record<string, unknown>): unknown {
  const evidenceKinds = recordValue(value.evidenceKinds);
  if (evidenceKinds !== undefined) return evidenceKinds;
  const projected = omitUndefinedDeep({
    satisfied: compactArray(value.satisfiedEvidenceKinds, 24),
    caveated: compactArray(value.caveatedEvidenceKinds, 24),
    failed: compactArray(value.failedEvidenceKinds, 24),
  });
  const record = recordValue(projected);
  if (record === undefined) return undefined;
  return Object.keys(record).length === 0 ? undefined : record;
}

function artifactRecordFromString(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "string" && value.trim().length > 0 ? { path: value } : undefined;
}

function compactArtifactAcceptanceCheck(value: unknown): unknown {
  const record = recordValue(value);
  if (record === undefined) return value;
  return omitUndefinedDeep({
    id: stringValue(record.id),
    status: stringValue(record.status),
    evidence: compactArtifactAcceptanceEvidence(record.evidence),
    diagnostics: compactDiagnostic(record.diagnostics),
  });
}

function compactArtifactAcceptanceEvidence(value: unknown): unknown {
  const record = recordValue(value);
  if (record === undefined) return undefined;
  return omitUndefinedDeep({
    requestedPath: stringValue(record.requestedPath),
    path: stringValue(record.path),
    resolvedPath: stringValue(record.resolvedPath),
    bytes: numberValue(record.bytes),
    sha256: stringValue(record.sha256),
    expected: stringValue(record.expected),
    mode: stringValue(record.mode),
    extensionMatches: booleanValue(record.extensionMatches),
    hasHtmlShape: booleanValue(record.hasHtmlShape),
    contentTruncated: booleanValue(record.contentTruncated),
    slideCount: numberValue(record.slideCount),
    signals: compactArray(record.signals, 12),
    staticSignals: compactArray(record.staticSignals, 12),
    requiredCapability: stringValue(record.requiredCapability),
    reason: compactDiagnostic(record.reason),
    providerId: stringValue(record.providerId),
  });
}

function compactDiagnostic(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (normalized.length <= 240) return normalized;
  return `${normalized.slice(0, 240)}...`;
}

function visibleListDirectoryProjection(value: Record<string, unknown>): string | undefined {
  const entries = Array.isArray(value.entries) ? value.entries : undefined;
  if (entries === undefined) return undefined;
  const typeCounts: Record<string, number> = {};
  const nameSamples: string[] = [];
  for (const entry of entries) {
    const record = recordValue(entry);
    const type = stringValue(record?.type) ?? "unknown";
    typeCounts[type] = (typeCounts[type] ?? 0) + 1;
    const name = stringValue(record?.name);
    if (name !== undefined && nameSamples.length < 8) nameSamples.push(name);
  }
  const projection = {
    schema: "agentloop.contextDirectoryListingProjection/v1",
    rootId: stringValue(value.rootId),
    entryCount: entries.length,
    typeCounts,
    nameSamples,
    sha256: digest(JSON.stringify(entries)),
    instruction: "Use this directory listing summary for navigation. Call find/index/read tools for exact paths or file contents.",
  };
  return JSON.stringify(omitUndefinedDeep(projection));
}

function sourceRefProjectionLimit(sourceType: string | undefined, sourceSchema: string | undefined): number {
  if (sourceType === "visible_search_text") return 4;
  if (sourceType === "visible_file_discovery") return 5;
  if (sourceType === "visible_directory") return 5;
  if (sourceSchema === "agentloop.visibleSearchSummary/v1" || sourceSchema === "agentloop.visibleSearchText/v1") return 4;
  if (sourceSchema === "agentloop.visibleFindFiles/v1") return 5;
  return 12;
}

function sourceRefLedgerLimit(sourceType: string | undefined, sourceSchema: string | undefined): number {
  if (sourceType === "visible_search_text") return 3;
  if (sourceType === "visible_file_discovery") return 3;
  if (sourceType === "visible_directory") return 3;
  if (sourceSchema === "agentloop.visibleSearchSummary/v1" || sourceSchema === "agentloop.visibleSearchText/v1") return 3;
  if (sourceSchema === "agentloop.visibleFindFiles/v1") return 3;
  return 8;
}

function compactEvidenceSourceRef(value: unknown): unknown {
  const record = recordValue(value);
  if (record === undefined) return value;
  const matchedBy = recordValue(record.matchedBy);
  return omitUndefinedDeep({
    sourceRefId: stringValue(record.sourceRefId),
    path: stringValue(record.path),
    rootId: stringValue(record.rootId),
    sha256: stringValue(record.sha256),
    bytes: numberValue(record.bytes),
    characters: numberValue(record.characters),
    decoding: recordValue(record.decoding),
    truncated: booleanValue(record.truncated),
    requestedPath: stringValue(record.requestedPath),
    resolvedPath: stringValue(record.resolvedPath),
    offset: numberValue(record.offset),
    limit: numberValue(record.limit),
    totalLines: numberValue(record.totalLines),
    nextOffset: numberValue(record.nextOffset),
    sheets: compactSheetRefs(record.sheets, 8),
    matchedBy: matchedBy === undefined ? undefined : omitUndefinedDeep({
      path: stringValue(matchedBy.path),
      pattern: stringValue(matchedBy.pattern),
    }),
    lines: Array.isArray(record.lines) ? record.lines.slice(0, 12) : undefined,
  });
}

function compactEvidenceFactForProjection(value: unknown): unknown {
  const record = recordValue(value);
  if (record === undefined) return value;
  const base = compactEvidenceFactForLedger(record);
  const baseRecord = recordValue(base);
  if (baseRecord === undefined) return base;
  const textPreview = stringValue(record.textPreview);
  return omitUndefinedDeep({
    ...baseRecord,
    fields: compactNameValueArray(record.fields, 12, 300),
    sections: compactNameValueArray(record.sections, 8, 700),
    textPreview: textPreview === undefined
      ? undefined
      : truncateForSummary(textPreview, SOURCE_FACT_TEXT_PREVIEW_PROJECTION_LIMIT),
    textPreviewCharacters: textPreview?.length,
    textPreviewSha256: textPreview === undefined ? undefined : digest(textPreview),
  });
}

function structuredToolEvidenceLedger(content: string): string | undefined {
  const value = parseJsonRecord(content);
  if (value === undefined) return undefined;
  const receipt = recordValue(value.evidenceReceipt);
  if (receipt === undefined) return undefined;
  const sourceRefs = Array.isArray(receipt.sourceRefs) ? receipt.sourceRefs : [];
  const facts = Array.isArray(receipt.facts) ? receipt.facts : [];
  const caveats = Array.isArray(receipt.caveats) ? receipt.caveats : [];
  const sourceType = stringValue(receipt.sourceType);
  const sourceRefLimit = sourceRefLedgerLimit(sourceType, stringValue(value.schema));
  const ledger = {
    schema: "agentloop.contextEvidenceLedger/v1",
    representation: "reference_only",
    contentLocation: commandOutputContentLocationProjection(value),
    contentSummary: recordValue(value.contentSummary),
    outputReferences: commandOutputReferences(value),
    sourceSchema: stringValue(value.schema),
    requested: numberValue(value.requested),
    returned: numberValue(value.returned),
    truncated: booleanValue(value.truncated),
    evidenceReceipt: {
      schema: stringValue(receipt.schema),
      sourceType,
      receiptId: stringValue(receipt.receiptId),
      sourceRefCount: sourceRefs.length,
      factCount: facts.length,
      sourceRefSamples: sourceRefLimit <= 0 ? undefined : sourceRefs.slice(0, sourceRefLimit).map(compactEvidenceSourceRef),
      factSummaries: facts.slice(0, 12).map(compactEvidenceFactForLedger),
      deliveryFacts: compactDeliveryFactsForContext(receipt.deliveryFacts),
      caveats: caveats.slice(0, 12),
      evidenceKinds: recordValue(receipt.evidenceKinds),
    },
    instruction: "Reference-only navigation and lifecycle metadata. Counts describe receipt entries, not business rows or whether data was acquired. Values omitted here are unavailable to this tool-less summarizer; preserve that gap. Exact facts remain in the original Result; this ledger cannot replace necessary observations.",
  };
  return JSON.stringify(omitUndefinedDeep(ledger));
}

const DELIVERY_FACTS_CONTEXT_CHARACTER_LIMIT = 8_000;
const DELIVERY_FACTS_PREVIEW_CHARACTER_LIMIT = 2_000;

/**
 * Delivery facts are owned by the producing tool or Skill.  The Runtime only
 * carries a bounded, schema-agnostic JSON projection forward so a subsequent
 * model turn can use computed facts without rereading the complete receipt.
 */
function compactDeliveryFactsForContext(value: unknown): unknown {
  if (value === undefined) return undefined;
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return undefined;
  const record = recordValue(value);
  return omitUndefinedDeep({
    schema: "agentloop.contextDeliveryFacts/v1",
    sourceSchema: stringValue(record?.schema),
    originalCharacters: serialized.length,
    originalSha256: digest(serialized),
    truncated: serialized.length > DELIVERY_FACTS_CONTEXT_CHARACTER_LIMIT,
    facts: serialized.length <= DELIVERY_FACTS_CONTEXT_CHARACTER_LIMIT ? value : undefined,
    preview: serialized.length <= DELIVERY_FACTS_CONTEXT_CHARACTER_LIMIT
      ? undefined
      : truncateForSummary(serialized, DELIVERY_FACTS_PREVIEW_CHARACTER_LIMIT),
  });
}

function compactEvidenceFactForLedger(value: unknown): unknown {
  const record = recordValue(value);
  if (record === undefined) return value;
  const hasTextGroups = Array.isArray(record.textGroups) && record.textGroups.length > 0;
  const samplePaths = Array.isArray(record.samplePaths) ? record.samplePaths.slice(0, 12) : undefined;
  const sampleMatches = Array.isArray(record.sampleMatches)
    ? record.sampleMatches.slice(0, hasTextGroups ? 3 : 8).map((item) => {
      const match = recordValue(item);
      if (match === undefined) return item;
      return omitUndefinedDeep({
        path: stringValue(match.path),
        line: numberValue(match.line),
        text: hasTextGroups ? undefined : typeof match.text === "string" ? match.text.slice(0, 240) : undefined,
        readRange: match.readRange,
      });
    })
    : undefined;
  const outline = Array.isArray(record.outline) ? record.outline.slice(0, 8) : undefined;
  const fields = compactNameValueArray(record.fields, 8, 180);
  const sections = compactNameValueArray(record.sections, 6, 240);
  return omitUndefinedDeep({
    kind: stringValue(record.kind),
    coverage: recordValue(record.coverage),
    resultArtifact: recordValue(record.resultArtifact),
    rootId: stringValue(record.rootId),
    path: stringValue(record.path),
    url: stringValue(record.url),
    title: stringValue(record.title),
    query: stringValue(record.query),
    pattern: stringValue(record.pattern),
    limit: numberValue(record.limit),
    maxMatches: numberValue(record.maxMatches),
    returned: numberValue(record.returned),
    returnedMatches: numberValue(record.returnedMatches),
    totalMatches: numberValue(record.totalMatches),
    totalFiles: numberValue(record.totalFiles),
    scannedFiles: numberValue(record.scannedFiles),
    totalBytes: numberValue(record.totalBytes),
    totalRows: numberValue(record.totalRows),
    totalRecords: numberValue(record.totalRecords),
    totalCells: numberValue(record.totalCells),
    bytes: numberValue(record.bytes),
    characters: numberValue(record.characters),
    decoding: recordValue(record.decoding),
    indexRef: stringValue(record.indexRef),
    matchesRef: stringValue(record.matchesRef),
    sha256: stringValue(record.sha256),
    truncated: booleanValue(record.truncated),
    compacted: booleanValue(record.compacted),
    extensions: recordValue(record.extensions),
    groups: compactCountGroups(record.groups, 20),
    fieldProfiles: compactFieldProfiles(record.fieldProfiles, 8, 8),
    spreadsheetProfile: compactSpreadsheetProfile(record.spreadsheetProfile),
    artifact: compactArtifactPointer(record.artifact),
    resultRef: tableAggregationResultRefProjection(record.resultRef),
    extractionSha256: stringValue(record.extractionSha256),
    textGroups: compactTextGroups(record.textGroups, 12, 240, 2),
    pathGroups: compactPathGroups(record.pathGroups, 12),
    samplePaths,
    sampleMatches,
    outline,
    fields,
    sections,
    excerptCharacters: typeof record.excerpt === "string" ? record.excerpt.length : undefined,
    excerptSha256: typeof record.excerpt === "string" ? digest(record.excerpt) : undefined,
  });
}

function tableAggregationResultRefProjection(value: unknown): unknown {
  const record = recordValue(value);
  if (record === undefined || stringValue(record.schema) !== "agentloop.tableAggregationResultRef/v1") return undefined;
  const coverage = recordValue(record.coverage);
  const results = Array.isArray(record.results) ? record.results.slice(0, 20).map((item) => {
    const result = recordValue(item);
    if (result === undefined) return item;
    return omitUndefinedDeep({
      queryIndex: numberValue(result.queryIndex),
      operation: stringValue(result.operation),
      field: stringValue(result.field),
      groupBy: stringValue(result.groupBy),
      where: Array.isArray(result.where) ? result.where.slice(0, 20) : undefined,
      inputRecordCount: numberValue(result.inputRecordCount),
      matchedRecordCount: numberValue(result.matchedRecordCount),
      groupCount: numberValue(result.groupCount),
      returnedGroupCount: numberValue(result.returnedGroupCount),
      resultPointer: stringValue(result.resultPointer),
      groupsPointer: stringValue(result.groupsPointer),
      complete: booleanValue(result.complete),
    });
  }) : undefined;
  return omitUndefinedDeep({
    schema: stringValue(record.schema),
    path: stringValue(record.path),
    sha256: stringValue(record.sha256),
    coverage: coverage === undefined ? undefined : omitUndefinedDeep({
      complete: booleanValue(coverage.complete),
      totalTables: numberValue(coverage.totalTables),
      totalRecords: numberValue(coverage.totalRecords),
      truncated: booleanValue(coverage.truncated),
    }),
    results,
    instruction: stringValue(record.instruction),
  });
}

function compactSpreadsheetProfile(value: unknown): unknown {
  const record = recordValue(value);
  if (record === undefined) return undefined;
  return omitUndefinedDeep({
    schema: stringValue(record.schema),
    workbookCount: numberValue(record.workbookCount),
    profiledWorkbookCount: numberValue(record.profiledWorkbookCount),
    truncated: booleanValue(record.truncated),
    signatures: Array.isArray(record.signatures) ? record.signatures.slice(0, 8).map((item) => {
      const signature = recordValue(item);
      if (signature === undefined) return item;
      return omitUndefinedDeep({
        signature: stringValue(signature.signature),
        count: numberValue(signature.count),
        samplePaths: Array.isArray(signature.samplePaths) ? signature.samplePaths.slice(0, 4) : undefined,
        sheetNames: Array.isArray(signature.sheetNames) ? signature.sheetNames.slice(0, 8) : undefined,
        sheetShapes: Array.isArray(signature.sheetShapes) ? signature.sheetShapes.slice(0, 8) : undefined,
      });
    }) : undefined,
    files: Array.isArray(record.files) ? record.files.slice(0, 8).map(compactSpreadsheetFileProfile) : undefined,
    caveats: compactArray(record.caveats, 8),
  });
}

function compactSpreadsheetFileProfile(value: unknown): unknown {
  const record = recordValue(value);
  if (record === undefined) return value;
  return omitUndefinedDeep({
    path: stringValue(record.path),
    extension: stringValue(record.extension),
    bytes: numberValue(record.bytes),
    workbookType: stringValue(record.workbookType),
    sheetCount: numberValue(record.sheetCount),
    signature: stringValue(record.signature),
    truncated: booleanValue(record.truncated),
    error: stringValue(record.error),
    sheets: Array.isArray(record.sheets) ? record.sheets.slice(0, 8).map(compactSpreadsheetSheetProfile) : undefined,
  });
}

function compactSpreadsheetSheetProfile(value: unknown): unknown {
  const record = recordValue(value);
  if (record === undefined) return value;
  return omitUndefinedDeep({
    name: stringValue(record.name),
    index: numberValue(record.index),
    declaredRange: stringValue(record.declaredRange),
    observedRange: stringValue(record.observedRange),
    rowCount: numberValue(record.rowCount),
    columnCount: numberValue(record.columnCount),
    nonEmptyCellCount: numberValue(record.nonEmptyCellCount),
    mergedCellCount: numberValue(record.mergedCellCount),
    formulaCellCount: numberValue(record.formulaCellCount),
    valueKinds: recordValue(record.valueKinds),
    candidateHeaders: Array.isArray(record.candidateHeaders) ? record.candidateHeaders.slice(0, 3).map((item) => {
      const header = recordValue(item);
      if (header === undefined) return item;
      return omitUndefinedDeep({
        row: numberValue(header.row),
        range: stringValue(header.range),
        nonEmptyCellCount: numberValue(header.nonEmptyCellCount),
        values: Array.isArray(header.values) ? header.values.slice(0, 12) : undefined,
      });
    }) : undefined,
  });
}

function compactSheetRefs(value: unknown, maximum: number): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, maximum).map((item) => {
    const record = recordValue(item);
    if (record === undefined) return item;
    return omitUndefinedDeep({
      name: stringValue(record.name),
      sourceRange: stringValue(record.sourceRange),
      rowCount: numberValue(record.rowCount),
      cellCount: numberValue(record.cellCount),
      truncated: booleanValue(record.truncated),
    });
  });
}

function compactArtifactPointer(value: unknown): unknown {
  const record = recordValue(value);
  if (record === undefined) return undefined;
  return omitUndefinedDeep({
    schema: stringValue(record.schema),
    path: stringValue(record.path),
    bytes: numberValue(record.bytes),
    sha256: stringValue(record.sha256),
  });
}

function compactTextGroups(value: unknown, maximum: number, textCharacters: number, maxSamplePaths: number): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, maximum).map((item) => {
    const record = recordValue(item);
    if (record === undefined) return item;
    return omitUndefinedDeep({
      text: typeof record.text === "string" ? truncateSingleLine(record.text, textCharacters) : undefined,
      textCharacters: typeof record.text === "string" ? record.text.length : undefined,
      textSha256: typeof record.text === "string" && record.text.length > textCharacters ? digest(record.text) : undefined,
      count: numberValue(record.count),
      samplePaths: Array.isArray(record.samplePaths) ? record.samplePaths.slice(0, maxSamplePaths) : undefined,
    });
  });
}

function compactPathGroups(value: unknown, maximum: number): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, maximum).map((item) => {
    const record = recordValue(item);
    if (record === undefined) return item;
    return omitUndefinedDeep({
      prefix: stringValue(record.prefix),
      count: numberValue(record.count),
    });
  });
}

function compactCountGroups(value: unknown, maximum: number): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, maximum).map((item) => {
    const record = recordValue(item);
    if (record === undefined) return item;
    return omitUndefinedDeep({
      key: stringValue(record.key),
      prefix: stringValue(record.prefix),
      value: stringValue(record.value),
      count: numberValue(record.count),
    });
  });
}

function compactFieldProfiles(value: unknown, maximum: number, maxTopValues: number): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, maximum).map((item) => {
    const record = recordValue(item);
    if (record === undefined) return item;
    return omitUndefinedDeep({
      field: stringValue(record.field),
      observed: numberValue(record.observed),
      uniqueValues: numberValue(record.uniqueValues),
      topValues: compactFieldProfileTopValues(record.topValues, maxTopValues),
      hierarchy: compactFieldProfileHierarchy(record.hierarchy, 12),
    });
  });
}

function compactFieldProfileTopValues(value: unknown, maximum: number): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, maximum).map((item) => {
    const record = recordValue(item);
    if (record === undefined) return item;
    return omitUndefinedDeep({
      value: typeof record.value === "string" ? truncateSingleLine(record.value, 180) : undefined,
      valueCharacters: typeof record.value === "string" ? record.value.length : undefined,
      count: numberValue(record.count),
      samplePaths: Array.isArray(record.samplePaths) ? record.samplePaths.slice(0, 2) : undefined,
    });
  });
}

function compactFieldProfileHierarchy(value: unknown, maximumNodes: number): unknown {
  const record = recordValue(value);
  if (record === undefined) return undefined;
  const nodes = Array.isArray(record.nodes)
    ? record.nodes.slice(0, maximumNodes).map((item) => {
      const node = recordValue(item);
      if (node === undefined) return item;
      return omitUndefinedDeep({
        path: Array.isArray(node.path) ? node.path.slice(0, 6) : undefined,
        count: numberValue(node.count),
      });
    })
    : undefined;
  return omitUndefinedDeep({
    delimiter: stringValue(record.delimiter),
    nodes,
  });
}

function compactNameValueArray(value: unknown, maximum: number, valueCharacters: number): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, maximum).map((item) => {
    const record = recordValue(item);
    if (record === undefined) return item;
    const value = typeof record.value === "string" ? record.value : undefined;
    return omitUndefinedDeep({
      name: stringValue(record.name),
      value: value === undefined ? undefined : truncateSingleLine(value, valueCharacters),
      valueCharacters: value === undefined ? undefined : value.length,
      valueSha256: value === undefined || value.length <= valueCharacters ? undefined : digest(value),
    });
  });
}

function truncateSingleLine(value: string, maximum: number): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized.length <= maximum ? normalized : `${normalized.slice(0, maximum)}...`;
}

function parseJsonRecord(content: unknown): Record<string, unknown> | undefined {
  if (typeof content !== "string") return recordValue(content);
  try {
    return recordValue(JSON.parse(content));
  } catch {
    return undefined;
  }
}

function resultRefProjection(value: unknown): Readonly<{
  schema: "agentloop.resultRef/v1";
  resultId: string;
}> | undefined {
  const record = recordValue(value);
  if (record === undefined || record.schema !== "agentloop.resultRef/v1") return undefined;
  const resultId = stringValue(record.resultId);
  if (!isRuntimeResultId(resultId)) return undefined;
  return { schema: "agentloop.resultRef/v1", resultId };
}

function resultRefFromMarker(content: string): ReturnType<typeof resultRefProjection> {
  const match = /\[Runtime ResultRef (\{"schema":"agentloop\.resultRef\/v1","resultId":"[^"]+"\})\]/u.exec(content);
  if (match?.[1] === undefined) return undefined;
  try {
    return resultRefProjection(JSON.parse(match[1]));
  } catch {
    return undefined;
  }
}

function resultRefFromContent(content: string): ReturnType<typeof resultRefProjection> {
  return resultRefProjection(parseJsonRecord(content)?.resultRef) ?? resultRefFromMarker(content);
}

/**
 * Preserve navigation fields already present in a canonical Tool result while
 * keeping the existing Runtime Result identity. These selectors are only a
 * bounded context view; they are not a second file/result state store.
 */
function resultContextSelectors(
  toolName: string,
  value: Record<string, unknown> | undefined,
): readonly Readonly<Record<string, unknown>>[] | undefined {
  if (value === undefined) return undefined;
  if (value.schema === "agentloop.contextCommandResult/v1" || toolName === "computer_run_command") {
    return ["stdout", "stderr"].flatMap((name) => {
      const stream = Array.isArray(value.streams)
        ? value.streams.map(recordValue).find((item) => item?.pointer === `/${name}`)
        : undefined;
      const characters = numberValue(stream?.characters)
        ?? (typeof value[name] === "string" ? (value[name] as string).length : undefined);
      return characters === undefined || characters === 0 ? [] : [{ pointer: `/${name}`, characters }];
    });
  }
  if (["computer_read_file", "computer_read_json"].includes(toolName) && Array.isArray(value.queries)) {
    return value.queries.slice(0, 24).flatMap((query) => {
      const record = recordValue(query);
      if (record === undefined) return [];
      return [omitUndefinedDeep({ pointer: record.resultPointer ?? record.pointer,
        offset: record.resultPointer === undefined ? record.offset : (typeof record.offset === "number" ? 0 : undefined),
        limit: record.returned ?? record.limit, sourcePointer: record.sourcePointer, sourceOffset: record.offset, nextRead: record.nextRead }) as Record<string, unknown>];
    });
  }
  if (toolName === "computer_read_file") {
    const location = recordValue(value.contentLocation);
    const path = stringValue(location?.path) ?? stringValue(value.resolvedPath) ?? stringValue(value.requestedPath) ?? stringValue(value.path);
    const contentSelector = location === undefined && value.schema !== "agentloop.contentReferenceRead/v1"
      ? undefined
      : omitUndefinedDeep({
        path,
        sha256: stringValue(location?.sha256),
        characterOffset: numberValue(value.characterOffset),
        returnedCharacters: numberValue(value.returnedCharacters),
        nextCharacterOffset: value.nextCharacterOffset === null
          ? null
          : numberValue(value.nextCharacterOffset),
        complete: booleanValue(value.complete),
      }) as Record<string, unknown>;
    const lineSelector = location !== undefined || path === undefined
      ? undefined
      : omitUndefinedDeep({
        path,
        revisionId: stringValue(value.revisionId),
        offset: numberValue(value.offset),
        limit: numberValue(value.limit),
        nextOffset: numberValue(value.nextOffset),
        totalLines: numberValue(value.totalLines),
      }) as Record<string, unknown>;
    const selector = contentSelector ?? lineSelector;
    return selector === undefined ? undefined : [selector];
  }
  if (toolName === "computer_write_file") {
    const receipt = recordValue(value.artifactReceipt);
    const artifact = recordValue(receipt?.artifact);
    const path = stringValue(artifact?.path) ?? stringValue(value.path);
    const selector = omitUndefinedDeep({
      path,
      revisionId: stringValue(value.revisionId),
      sha256: stringValue(artifact?.sha256) ?? stringValue(value.sha256),
      bytes: numberValue(artifact?.bytes) ?? numberValue(value.bytes),
      characters: numberValue(artifact?.characters) ?? numberValue(value.characters),
    }) as Record<string, unknown>;
    return Object.keys(selector).length === 0 ? undefined : [selector];
  }
  return undefined;
}

function preserveResultRef(projection: string | undefined, canonicalContent: string): string | undefined {
  if (projection === undefined) return undefined;
  const ref = resultRefFromContent(canonicalContent);
  if (ref === undefined) return projection;
  const projected = parseJsonRecord(projection);
  return projected === undefined ? projection : JSON.stringify({ ...projected, resultRef: ref });
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function compactArray(value: unknown, maximum: number): unknown[] | undefined {
  return Array.isArray(value) ? value.slice(0, maximum) : undefined;
}

function omitUndefinedDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitUndefinedDeep);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, omitUndefinedDeep(item)]),
  );
}

function skillNameFromArguments(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const name = (value as Record<string, unknown>).name;
  return typeof name === "string" ? name : undefined;
}

function samePromptProjectionPolicy(
  left: PromptProjectionDecision | undefined,
  right: PromptProjectionDecision | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

function assertClosedToolProtocol(messages: readonly ModelMessage[]): void {
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) {
        if (pending.has(call.id)) throw contextBudgetError(`Duplicate ToolCall ID in context: ${call.id}`);
        pending.add(call.id);
      }
      continue;
    }
    if (message.role !== "tool") continue;
    if (!pending.delete(message.toolCallId)) {
      throw contextBudgetError(`ToolResult has no matching ToolCall: ${message.toolCallId}`);
    }
  }
  if (pending.size > 0) {
    throw contextBudgetError("Model context contains ToolCalls without results", {
      pendingToolCallIds: [...pending],
    });
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function escapeXmlAttribute(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;");
}

function contextBudgetError(message: string, details?: Readonly<Record<string, unknown>>): AppError {
  return new ContextBudgetError(message, details);
}

class ContextBudgetError extends AppError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) { super("MODEL_ERROR", message, 502, details); }
}

function errorEventDetails(error: unknown): Record<string, unknown> {
  if (error instanceof AppError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    };
  }
  if (error instanceof Error) {
    return { code: "INTERNAL_ERROR", message: error.message };
  }
  return { code: "INTERNAL_ERROR", message: String(error) };
}

function promptJson(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
}
