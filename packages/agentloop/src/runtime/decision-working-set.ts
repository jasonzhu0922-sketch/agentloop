import { resultReadDiagnosticFromContent, resultReadFailureSelection, type ResultReadDiagnostic } from "../tools/result-read-diagnostic.ts";
import { deriveJsonReadCoverage, deriveJsonReadSelections } from "./json-read-state.ts";
import { createHash } from "node:crypto";
import type { CommittedDecisionRecords } from "./committed-decision-records.ts";
import type { ModelMessage } from "./contracts.ts";
import type { CurrentDecisionView } from "./current-decision-view.ts";
import { parseRuntimeResultRef, type RuntimeResultRef } from "./runtime-result.ts";
import { decisionContextArgumentUpdates, decisionContextArgumentDecisions, toolCallWithoutDecisionContext } from "./decision-context-transport.ts";
import { deriveCurrentEvidence, type CurrentEvidence, type CurrentEvidenceInventoryEntry } from "./current-evidence.ts";
import { successfulObservation, observationFact, observationBasis, observationHash } from "./observation-identity.ts";

/** Derived from the existing committed transcript, never an authority or database. */
export interface DecisionContextItem {
  readonly id: string;
  readonly revision: string;
  readonly supersedes?: { readonly id: string; readonly revision: string };
  readonly category: "observation" | "inference" | "unknown" | "conflict" | "decision" | "commitment";
  readonly text: string;
  readonly scope: string;
  readonly certainty: "observed" | "tentative" | "unknown";
  readonly status: "active" | "resolved";
  readonly authority: "model";
  readonly source: { readonly toolCallIds: readonly string[]; readonly canonicalState?: CurrentDecisionView["identity"]["canonicalState"] };
  readonly evidence: readonly { toolCallId: string; result?: RuntimeResultRef }[];
  readonly version?: { path: string; versionId: string };
}
export interface DecisionWorkingSet {
  /** Canonical progress projection for the current decision boundary. It is
   * derived from CurrentDecisionView, Action/Result records and the same
   * working-set frontier; it owns no additional facts or permissions. */
  readonly progress?: {
    readonly schema: "agentloop.progressView/v1";
    readonly state: "continue" | "repeated_observation" | "review_required" | "recovery_required" | "ready_for_assessment";
    readonly currentWork: { readonly stepId: string };
    readonly evidence: { readonly projectedResultRefs: readonly string[]; readonly boundResultRefs: readonly string[]; readonly unreadResultCount: number; readonly pendingToolCallCount: number; readonly assessmentGapCount: number; readonly missingEvidenceKinds: readonly string[] };

  };
  /** Bounded negative observations. A diagnostic is not consumed evidence. */
  readonly recentResultReadDiagnostics?: readonly { readonly toolCallId: string; readonly diagnostic: ResultReadDiagnostic; readonly correctionObserved?: { readonly toolCallId: string; readonly scope: "partial_selection_only" } }[];
  readonly jsonReadState?: readonly ReturnType<typeof deriveJsonReadSelections>[];
  readonly jsonReadCoverage?: ReturnType<typeof deriveJsonReadCoverage>;
  readonly schema: "agentloop.decisionWorkingSet/v1";
  readonly items: readonly DecisionContextItem[];
  /** Formal events are the semantic source. Legacy messages are an explicitly
   * degraded compatibility projection and cannot authorize history release. */
  readonly semanticSource: "committed_events" | "legacy_messages";
  readonly semanticBasisDigest: string;
  readonly observationBasisDigest?: string;
  readonly historicalItemCount: number;
  readonly absorbedExchangeCount: number;
  readonly retainedExchangeCount: number;
  /** Exact evidence materialized by Runtime even when the model emits no updates. */
  readonly currentEvidence?: readonly CurrentEvidence[];
  /** Stable semantic membership independent of Provider release and prompt
   * transport budgets. Bodies remain exact in currentEvidence or history. */
  readonly evidenceInventory: readonly CurrentEvidenceInventoryEntry[];
  /** The model's current task interpretation joined to its committed action.
   * This never closes a canonical gap or proves a domain fact. */
  readonly currentDecision?: {
    readonly authority: "model";
    readonly target: string;
    readonly progress: string;
    readonly remaining: string;
    readonly purpose: string;
    readonly disposition: "carry" | "retain";
    readonly evidence: readonly { readonly toolCallId: string; readonly result?: RuntimeResultRef }[];
    readonly inputResults?: NonNullable<import("./execution-history-projection.ts").ExecutionHistoryBasis["contextInputResults"]>;
    readonly source: { readonly toolCallId: string; readonly toolName: string; readonly identity: CurrentDecisionView["identity"]; readonly result?: RuntimeResultRef };
    readonly outcome: { readonly invocationStatus: string; readonly operationStatus: string; readonly receipt: "committed" | "missing" };
    /** Matching arguments are a navigation hint, never permission to skip/retry effects. */
    readonly priorMatchingSuccess?: { readonly count: number; readonly toolCallId: string; readonly result?: RuntimeResultRef; readonly identityIntegrity?: "verified" | "unknown" };
  };
  /** Other actions in the same decision batch; none is overwritten by a sibling. */
  readonly parallelDecisions?: readonly NonNullable<DecisionWorkingSet["currentDecision"]>[];
  /** Runtime observation frontier; semantic prose can predate these effects. */
  readonly latestCommittedAction?: {
    readonly checkpointOrdinal: number;
    readonly toolCalls: readonly { readonly toolCallId: string; readonly toolName: string; readonly arguments: unknown; readonly resultRef?: RuntimeResultRef;
      readonly invocationStatus: string; readonly operationStatus: string; readonly receipt: "committed" | "missing";
      /** Same operation arguments are navigation only, never source equivalence or replay permission. */
      readonly priorMatchingInvocation?: { readonly count: number; readonly toolCallId: string; readonly resultRef?: RuntimeResultRef;
        readonly invocationStatus: string; readonly operationStatus: string; readonly sourceEquivalence: "not_established" };
    }[];
  };
  readonly historicalObservationCount?: number;
  readonly materializedObservationCount?: number;
  /** Completed observations not yet reconciled; explicit incompleteness, not a summary. */
  readonly pendingToolCallIds: readonly string[];
  /** Request-local names for currently relevant committed observations. */
  readonly evidenceReferences?: readonly { readonly ref: string; readonly toolCallId: string; readonly resultId?: string }[];
  readonly evidenceReferenceScope?: { readonly runId: string; readonly planId: string; readonly stepId: string };
  readonly rejectionCount: number;
  readonly rejectedUpdates?: readonly { readonly id?: string; readonly reason: string; readonly expectedRevision?: string; readonly missingFields?: readonly string[]; readonly invalidFields?: readonly string[]; readonly taskBlocking?: false }[];
  readonly gaps: readonly string[];
  readonly history?: { readonly anchor: RuntimeResultRef; readonly runId: string; readonly planId: string; readonly stepId: string };
}
interface Exchange {
  readonly assistant: Extract<ModelMessage, { role: "assistant" }>;
  readonly results: readonly Extract<ModelMessage, { role: "tool" }>[];
  readonly start: number;
  readonly end: number;
}
export const ACTION_DECISION_INSTRUCTION = "Optional actionHistory records a model interpretation before its action, followed by the actual committed outcome. It is not the current backlog or proof of completion. If a new interpretation is needed, decision uses target/progress/remaining/purpose, visible evidence and disposition. carry declares all still-needed content of cited observations is preserved in the interpretation and current items; otherwise retain. Current sources stay exact; only inactive carried detail can retire. Preserve unresolved conflicts and commitments with updates. priorMatchingSuccess requires verified observation identity; it grants no reuse/retry permission.";

export const DECISION_WORKING_SET_INSTRUCTION = [
  "Decide from the exact user goal/authority, current state/products and exact evidence. Use native results, currentEvidence and verified domainSelections at contentPointer in runtime_domain_context directly. Read history only for missing required details. Runtime materializes committed Results without a model summary or maintenance turn. arguments identify source selection; result is the observed receipt, never proof of domain truth, completeness, authorization or completion. Different scopes/versions remain distinct. A replacement file does not repair a conclusion from another scope. Check conflicts before combining values.",
  "Current needs come from currentDecisionView.currentGap and the current stage. Use exact currentEvidence and the latestCommittedAction receipt frontier before choosing more work. Its priorMatchingInvocation identifies an earlier same-tool/same-argument call, including failed or unknown outcomes; inspect the existing result before repeating. It establishes neither source equivalence nor replay permission. ActionHistory is historical interpretation; pending/remaining text there cannot undo a later outcome. Operation success does not establish semantic completion. Historical does not mean resolved. Missing necessary content remains a gap; read it before relying on it.",
  "The progress projection is a Runtime view of the same currentDecisionView and Action/Result frontier. state=repeated_observation means a same-operation result was committed without a new semantic basis; state=ready_for_assessment means the current evidence may be submitted for Assessment; state=review_required or recovery_required identifies the formal boundary. A new Result address alone never changes progress.",
  "Optional _agentloopContext.updates records CHANGED semantic findings, conflicts, unknowns, decisions or promises alongside a normal action. Runtime strips it before execution. Do not duplicate exact receipts, journal steps, emit updates as prose, or call tools solely to maintain state. Final answers use pending receipts directly.",
  "Reuse stable item ids for the same subject/scope; preserve necessary exact values, conflicts and uncertainty. Distinct sources stay distinct. evidence accepts visible @e aliases, exact Result IDs or call IDs bound to this request. Use Runtime-prepared bound input Result IDs only when currently authorized; they are inputResults, not local Tool observations. Never invent references or cite an unexecuted call. Runtime checks provenance and presented revisions; all item content remains model interpretation.",
  "disposition=carry declares text contains ALL still-needed content of its cited observations; completed exchanges may then leave input if effect/protocol safety permits. retain keeps the original content. Do not claim carry merely to shorten input. version binds only an observed current file version. Superseded/deleted version-bound items leave the current view without resolving unrelated issues.",
  "To resolve an existing issue/unknown/promise, name its current id in resolves, explain the resolution and cite NEW successful evidence. A same-id finding may resolve its prior unknown incarnation. Tool success alone closes neither unrelated issues nor canonical gaps. Rejected updates preserve prior state/evidence and need no repair-only turn.",
  'History remains durable. read_result(resultId=history.anchor.resultId,view="step_history",pointer="/entries",offset/limit) locates exchanges; view="producer_exchange",toolCallId retrieves exact arguments/text/receipts. Default view reads the authorized Result. Reuse acquired same-version windows. jsonReadCoverage merges exact consumed item ranges only within the same authorized source version. A final page with hasMore=false can have sourceComplete=false; combine it with earlier retained windows. Reading coverage never approves an answer. Recover existing output from its recorded Result.',
].join("\n");

/** Complete native exchanges only. Unknown, partial and provider state stay native. */
function exchanges(messages: readonly ModelMessage[]): Exchange[] {
  const output: Exchange[] = [];
  for (let start = 0; start < messages.length; start++) {
    const assistant = messages[start];
    if (assistant.role !== "assistant" || !assistant.toolCalls?.length) continue;
    let end = start + 1;
    const results: Exchange["results"][number][] = [];
    while (messages[end]?.role === "tool") results.push(messages[end++] as Exchange["results"][number]);
    const ids = new Set(assistant.toolCalls.map(call => call.id));
    if (ids.size === assistant.toolCalls.length && results.length === ids.size
      && new Set(results.map(result => result.toolCallId)).size === ids.size
      && results.every(result => ids.has(result.toolCallId) && assistant.toolCalls!.some(call => call.id === result.toolCallId && call.name === result.name))) {
      output.push({ assistant, results, start, end });
      start = end - 1;
    }
  }
  return output;
}

/** Omit only matched pairs in a request-local copy. The caller establishes
 * release eligibility from the original complete transcript, never a subset. */
export function omitTransferredCalls(messages: readonly ModelMessage[], ids: ReadonlySet<string>): ModelMessage[] {
  const kept: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role === "tool" && ids.has(message.toolCallId)) continue;
    if (message.role === "assistant" && message.toolCalls?.some(call => ids.has(call.id))) {
      const toolCalls = message.toolCalls.filter(call => !ids.has(call.id));
      if (toolCalls.length) kept.push({ ...message, toolCalls });
    } else kept.push(message);
  }
  return kept;
}

export function deriveDecisionWorkingSet(input: {
  readonly runId: string;
  readonly messages: readonly ModelMessage[];
  readonly currentView?: CurrentDecisionView;
  /** Authoritative semantic input. messages only control native protocol release. */
  readonly records?: CommittedDecisionRecords;
  /** Enabled with an authorized history reader; native-required batches are
   * inventoried semantically but do not duplicate their bodies in this view. */
  readonly materializeObservations?: boolean;
  /** Native transport permission is separate from semantic evidence membership. */
  readonly releaseNativeExchanges?: boolean;
  /** Omission conservatively preserves reasoning-bearing native exchanges. */
  readonly reasoningHistoryPolicy?: "retain" | "releasable";
  readonly evidenceBudgetCharacters?: number;
  readonly evidenceEntryCharacters?: number;
  /** Effectful first consumption uses the actual native action/result continuation. */
  readonly retainUnconsumedEffects?: boolean;
  readonly retainUnconsumedReads?: boolean;
  /** True evaluates all eligible reads under pressure. A set limits
   * reevaluation to prior exits. Neither bypasses current evidence checks. */
  readonly releaseConsumedReads?: boolean | ReadonlySet<string>;
  /** Last verified presentation checkpoint for a currently readable Result. */
  readonly rereadableFrontier?: ReadonlyMap<string, number>;
  readonly domainCovered?: ReadonlySet<string>;
  readonly domainReplacements?: ReadonlyMap<string, { calls: string[]; targets: string[] }>;
  readonly domainReasons?: ReadonlyMap<string,string>;
}) {
  const batches = exchanges(input.messages);
  const inScope = (identity: CurrentDecisionView["identity"] | undefined) => identity?.runId === input.runId
    && (input.currentView === undefined || input.currentView.identity.stepId === "unknown" || identity.stepId === input.currentView.identity.stepId && identity.planId === input.currentView.identity.planId);
  // Message-only hosts remain compatible; the kernel passes committed records.
  // Semantics do not depend on whether a call formed a Provider-valid exchange.
  const semanticSource = input.records === undefined ? "legacy_messages" as const : "committed_events" as const;
  const records: CommittedDecisionRecords = input.records ?? {
    checkpoints: input.messages.flatMap((message, position) => message.role === "assistant" && message.toolCalls?.length
      ? [{ position, content: message.content, toolCalls: message.toolCalls, basis: message.executionHistoryBasis }] : []),
    observations: input.messages.flatMap((message, position) => message.role === "tool" ? [{ ...message, position }] : []),
  };
  const owners = new Map<string, CommittedDecisionRecords["checkpoints"][number][]>();
  for (const checkpoint of records.checkpoints) for (const call of checkpoint.toolCalls) {
    owners.set(call.id, [...(owners.get(call.id) ?? []), checkpoint]);
  }
  const byId = new Map(records.observations.flatMap(result => {
    const candidates = owners.get(result.toolCallId) ?? [];
    const checkpoint = candidates.length === 1 && !records.ambiguousToolCallIds?.includes(result.toolCallId) ? candidates[0] : undefined;
    return checkpoint?.toolCalls.some(call => call.id === result.toolCallId && call.name === result.name)
      ? [[result.toolCallId, { checkpoint, result }] as const] : [];
  }));
  // Index acknowledged successes once. Looking up a previous attempt must not
  // rescan the entire ledger for each ordinary decision during reconstruction.
  const priorSuccesses = new Map<string, { availableAt: number; result: CommittedDecisionRecords["observations"][number] }[]>();
  for (const [id, { checkpoint, result }] of byId) {
    if (!inScope(checkpoint.basis?.identity) || !checkpoint.basis || result.isError
      || result.executionOutcome?.invocationStatus !== "completed" || result.executionOutcome.operationStatus !== "succeeded") continue;
    const call = checkpoint.toolCalls.find(call => call.id === id)!;
    const key = successfulObservation({ ...result, ...result.executionOutcome })?.requestKey;
    if (key === undefined) continue;
    const entries = priorSuccesses.get(key) ?? [];
    entries.push({ availableAt: Math.max(checkpoint.position, result.position), result });
    priorSuccesses.set(key, entries);
  }
  for (const entries of priorSuccesses.values()) entries.sort((a, b) => a.availableAt - b.availableAt);
  const items = new Map<string, DecisionContextItem>();
  let currentDecision: DecisionWorkingSet["currentDecision"];
  let parallelDecisions: DecisionWorkingSet["parallelDecisions"];
  let acceptedUpdateCount = 0;
  const absorbed = new Set<string>();
  const resolvedEvidence = new Set<string>();
  const rejections: { at: number; index: number; reason: string }[] = [];
  const unresolvedRejections = new Map<string, NonNullable<DecisionWorkingSet["rejectedUpdates"]>[number]>();
  for (const checkpoint of records.checkpoints) {
    const basis = checkpoint.basis;
    if (!basis || !inScope(basis.identity)) continue;
    const checkpointDecisions: NonNullable<DecisionWorkingSet["currentDecision"]>[] = [];
    for (const call of checkpoint.toolCalls) {
      if (!basis.contextArgumentTools?.includes(call.name)) continue;
      const proposal = decisionContextArgumentDecisions([call], basis.contextArgumentTools, basis.contextEvidenceBindings)[0]?.decision;
      // Old committed archives have no decision frame. Never invent one from
      // prose or receipts; require it only when the persisted request offered it.
      const envelope = record(record(call.arguments)?._agentloopContext);
      const submitted = envelope !== undefined && Object.hasOwn(envelope, "decision");
      if (proposal === undefined && !basis.contextDecisionRequired && !submitted) continue;
      const refs = proposal?.evidence;
      const inputResults = (basis.contextInputResults ?? []).filter(entry =>
        typeof entry?.version === "string" && entry.version.length > 0 && parseRuntimeResultRef(entry.result) !== undefined
        && entry.scope !== undefined
        && entry.scope.runId === basis.identity.runId && entry.scope.planId === basis.identity.planId
        && entry.scope.stepId === basis.identity.stepId && entry.scope.planVersion === basis.identity.planVersion
        && (input.currentView?.identity.planVersion === undefined || input.currentView.identity.planVersion === entry.scope.planVersion)
        && input.currentView?.contract.resultBindings.some(binding => binding.result.resultId === entry.result.resultId));
      const isInput = (id: string) => inputResults.some(entry => entry.result.resultId === id);
      const valid = proposal && text(proposal.target, 240) && text(proposal.progress, 1600)
        && text(proposal.remaining, 1600) && text(proposal.purpose, 1000) && strings(refs, 32)
        && ["carry", "retain"].includes(String(proposal.disposition))
        && refs.every(id => {
          if (isInput(id)) return true;
          const source = byId.get(id);
          const identity = source?.checkpoint.basis?.identity;
          return source && source.result.position < checkpoint.position && source.checkpoint !== checkpoint
            && inScope(source.checkpoint.basis?.identity)
            && identity?.planId === basis.identity.planId && identity?.stepId === basis.identity.stepId
            && (basis.contextEvidenceToolCallIds === undefined || basis.contextEvidenceToolCallIds.includes(id));
        }) && owners.get(call.id)?.length === 1 && !records.ambiguousToolCallIds?.includes(call.id);
      if (!valid) {
        rejections.push({ at: checkpoint.position, index: -1, reason: "invalid_action_decision" });
        unresolvedRejections.set("action-decision", { reason: "invalid_action_decision", taskBlocking: false });
        continue;
      }
      unresolvedRejections.delete("action-decision");
      const sourceResult = byId.get(call.id)?.result;
      const key = sourceResult ? successfulObservation({ ...sourceResult, ...sourceResult.executionOutcome })?.requestKey : undefined;
      const matching = key === undefined ? [] : priorSuccesses.get(key) ?? [];
      let low = 0, high = matching.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (matching[mid].availableAt < checkpoint.position) low = mid + 1; else high = mid;
      }
      const previous = matching[low - 1]?.result;
      checkpointDecisions.push({
        authority: "model", target: proposal.target as string, progress: proposal.progress as string,
        remaining: proposal.remaining as string, purpose: proposal.purpose as string,
        disposition: proposal.disposition as "carry" | "retain",
        evidence: [...new Set(refs as string[])].filter(id => !isInput(id)).map(id => ({ toolCallId: id,
          ...(observationRef(byId.get(id)!.result) ? { result: observationRef(byId.get(id)!.result) } : {}) })),
        ...(inputResults.some(entry => refs.includes(entry.result.resultId)) ? {
          inputResults: inputResults.filter(entry => refs.includes(entry.result.resultId)),
        } : {}),
        source: { toolCallId: call.id, toolName: call.name, identity: basis.identity,
          ...(sourceResult && observationRef(sourceResult) ? { result: observationRef(sourceResult) } : {}) },
        outcome: { invocationStatus: sourceResult?.executionOutcome?.invocationStatus ?? "unknown",
          operationStatus: sourceResult?.executionOutcome?.operationStatus ?? "unknown", receipt: sourceResult ? "committed" : "missing" },
        ...(previous ? { priorMatchingSuccess: { count: low, toolCallId: previous.toolCallId,
          identityIntegrity: "verified",
          ...(observationRef(previous) ? { result: observationRef(previous) } : {}) } } : {}),
      });
    }
    if (checkpointDecisions.length) {
      currentDecision = checkpointDecisions.at(-1);
      parallelDecisions = checkpointDecisions.slice(0, -1);
      // A malformed sibling cannot authorize partial retirement of a batch.
      const expectedDecisions = checkpoint.toolCalls.filter(call => {
        const envelope = record(record(call.arguments)?._agentloopContext);
        return basis.contextArgumentTools?.includes(call.name)
          && (basis.contextDecisionRequired || envelope !== undefined && Object.hasOwn(envelope, "decision"));
      }).length;
      if (checkpointDecisions.length === expectedDecisions) {
        for (const frame of checkpointDecisions) if (frame.disposition === "carry") frame.evidence.forEach(ref => absorbed.add(ref.toolCallId));
      }
    }
    const updates = decisionContextArgumentUpdates(checkpoint.toolCalls, basis.contextArgumentTools, basis.contextEvidenceBindings);
    if (updates.length > 20) {
      rejections.push({ at: checkpoint.position, index: -1, reason: "invalid_progress_envelope" });
      unresolvedRejections.set("envelope", { reason: "invalid_progress_envelope", taskBlocking: false });
      continue;
    }
    unresolvedRejections.delete("envelope");
    for (const [index, raw] of updates.entries()) {
      const value = record(raw);
      if (value?.kind !== "context") continue;
      const reject = (reason: string, repair: { expectedRevision?: string; missingFields?: readonly string[]; invalidFields?: readonly string[] } = {}) => {
        rejections.push({ at: checkpoint.position, index, reason });
        unresolvedRejections.set(typeof value.id === "string" ? value.id : "invalid-id", { ...(typeof value.id === "string" ? { id: value.id } : {}), reason, taskBlocking: false, ...repair });
      };
      if (!text(value.id, 120) || !text(value.text, 4000) || !text(value.scope, 1000)
        || !["observation", "inference", "unknown", "conflict", "decision", "commitment"].includes(String(value.category))
        || !["observed", "tentative", "unknown"].includes(String(value.certainty))
        || !strings(value.evidence, 32) || !value.evidence.length
        || !["carry", "retain"].includes(String(value.disposition)) || ["absorbs", "status", "replaces"].some(key => Object.hasOwn(value, key))) {
        reject("invalid_context_item", {
          missingFields: ["id", "category", "text", "scope", "certainty", "evidence", "disposition"].filter(key => value[key] === undefined),
          invalidFields: [
            ...(!text(value.id, 120) ? ["id"] : []), ...(!text(value.text, 4000) ? ["text"] : []), ...(!text(value.scope, 1000) ? ["scope"] : []),
            ...(!["observation", "inference", "unknown", "conflict", "decision", "commitment"].includes(String(value.category)) ? ["category"] : []),
            ...(!["observed", "tentative", "unknown"].includes(String(value.certainty)) ? ["certainty"] : []),
            ...(!strings(value.evidence, 32) || !value.evidence.length ? ["evidence"] : []),
            ...(!["carry", "retain"].includes(String(value.disposition)) ? ["disposition"] : []),
            ...["absorbs", "status", "replaces"].filter(key => Object.hasOwn(value, key)),
          ],
        }); continue;
      }
      // Only the current item and request-pinned revision can be updated.
      // Renaming/retirement uses explicit resolves, never a parallel input protocol.
      const previous = items.get(value.id);
      const presented = basis.contextItemRevisions?.[value.id];
      if (previous?.revision !== presented) {
        reject("presented_revision_required", previous ? { expectedRevision: previous.revision } : {}); continue;
      }
      const refs = [...new Set(value.evidence)];
      if (refs.some(id => {
        const source = byId.get(id);
        const identity = source?.checkpoint.basis?.identity;
        return !source || source.result.position >= checkpoint.position || source.checkpoint === checkpoint
          || (basis.contextEvidenceToolCallIds !== undefined && !basis.contextEvidenceToolCallIds.includes(id))
          || identity?.runId !== input.runId
          || identity.planId !== basis.identity.planId || identity.stepId !== basis.identity.stepId;
      })) { reject("uncommitted_or_out_of_scope_evidence"); continue; }
      // Resolution needs changed successful evidence; this validates provenance,
      // not the model's semantic conclusion. Canonical gaps are never touched.
      const version = record(value.version);
      if (value.version != null && (!version || !text(version.path, 1000) || !text(version.versionId, 128)
        || !basis.workProductVersions?.some(object => object.path === version.path
          && object.versionId === version.versionId && object.evidenceToolCallIds?.some(id => (value.evidence as string[]).includes(id))))) {
        reject("unobserved_current_version"); continue;
      }
      // Replacing an unresolved item cannot erase its evidence of a conflict,
      // unknown, or promise. A resolution must take responsibility for it.
      if (previous && previous.status === "active" && ["conflict", "unknown", "commitment"].includes(previous.category)
        && (value.category !== previous.category || previous.evidence.some(ref => !refs.includes(ref.toolCallId)))
        && !(Array.isArray(value.resolves) && value.resolves.includes(previous.id))) {
        reject("unresolved_item_requires_explicit_resolution"); continue;
      }
      const resolvedItems: DecisionContextItem[] = [];
      if (value.resolves !== undefined) {
        if (!strings(value.resolves, 20) || new Set(value.resolves).size !== value.resolves.length) { reject("invalid_item_resolution"); continue; }
        let invalidResolution: string | undefined;
        for (const id of value.resolves) {
          const target = items.get(id);
          if (!target || target.status !== "active"
            || basis.contextItemRevisions?.[id] !== target.revision
            || target.version && !basis.workProductVersions?.some(version => version.path === target.version!.path && version.versionId === target.version!.versionId)) {
            invalidResolution = "resolution_requires_presented_item"; break;
          }
          const newObservation = value.evidence.some(id => {
            const result = byId.get(id)!.result;
            return !result.isError && result.executionOutcome?.operationStatus === "succeeded"
              && !target.evidence.some(ref => ref.toolCallId === id);
          });
          // A model may correct its interpretation of already acquired facts.
          // This retires only its own item, never a canonical evidence gap or
          // physical failure. A new observation claim still needs new evidence.
          const revisedInterpretation = ["inference", "decision"].includes(value.category as string) && value.text !== target.text
            && value.evidence.some(id => target.evidence.some(ref => ref.toolCallId === id)
              && byId.get(id)?.result.executionOutcome?.operationStatus === "succeeded");
          if (!newObservation && !revisedInterpretation) { invalidResolution = "resolution_requires_new_successful_evidence"; break; }
          resolvedItems.push(target);
        }
        if (invalidResolution) { reject(invalidResolution); continue; }
      }
      const evidence = value.evidence.map(id => {
        const result = byId.get(id)!.result;
        const parsed = json(result.content);
        const ref = result.resultRef ?? parseRuntimeResultRef(parsed?.resultRef) ?? parseRuntimeResultRef(parsed?.sourceResultRef);
        return { toolCallId: id, ...(ref ? { result: ref } : {}) };
      });
      const item: DecisionContextItem = {
        id: value.id, revision: hash(JSON.stringify([checkpoint.toolCalls.map(call => call.id), index, raw])),
        ...(previous === undefined ? {} : { supersedes: { id: previous.id, revision: previous.revision } }),
        category: value.category as DecisionContextItem["category"], text: value.text, scope: value.scope,
        certainty: value.certainty as DecisionContextItem["certainty"], status: "active",
        authority: "model", evidence,
        source: { toolCallIds: checkpoint.toolCalls.map(call => call.id),
          ...(basis.identity.canonicalState === undefined ? {} : { canonicalState: basis.identity.canonicalState }) },
        ...(version ? { version: { path: version.path as string, versionId: version.versionId as string } } : {}),
      };
      items.set(item.id, item);
      // This records an explicit model resolution, not Runtime validation or
      // canonical gap closure. Every target was pinned to the request revision
      // and checked above; the complete update is applied atomically.
      for (const target of resolvedItems) {
        target.evidence.forEach(ref => resolvedEvidence.add(ref.toolCallId));
        // A finding can explicitly resolve its previous unknown incarnation
        // under the same stable id. Keep the new current fact; its supersedes
        // link already identifies the retired item revision.
        if (target.id === item.id) continue;
        items.set(target.id, { ...target, status: "resolved",
          revision: hash(JSON.stringify(["resolve", target.revision, item.revision])),
          supersedes: { id: target.id, revision: target.revision },
          source: item.source,
          evidence: [...target.evidence, ...item.evidence.filter(ref => !target.evidence.some(previous => previous.toolCallId === ref.toolCallId))],
        });
        unresolvedRejections.delete(target.id);
      }
      acceptedUpdateCount++;
      unresolvedRejections.delete(item.id);
      if (value.disposition === "carry") for (const id of value.evidence) absorbed.add(id);
    }
  }
  const active = [...items.values()].filter(item => item.status === "active" && (!item.version || !input.currentView
    || input.currentView.workProducts.objects.some(object => object.path === item.version!.path && object.currentVersionId === item.version!.versionId && object.presence === "present")));
  const required = new Set(active.flatMap(item => item.evidence.map(ref => ref.toolCallId)));
  for (const frame of currentActionDecisions({ currentDecision, parallelDecisions })) {
    frame.evidence.forEach(ref => required.add(ref.toolCallId));
    required.add(frame.source.toolCallId);
  }
  for (const issue of input.currentView?.workProducts.issues ?? []) if (issue.applicability === "current") issue.evidenceToolCallIds.forEach(id => required.add(id));
  for (const diagnostic of input.currentView?.workProducts.diagnostics ?? []) if (diagnostic.applicability !== "historical") required.add(diagnostic.toolCallId);
  for (const diagnostic of input.currentView?.evidence?.evidenceDecision?.diagnostics ?? []) required.add(diagnostic.toolCallId);
  const requiredRefs = new Set(input.currentView?.contract.resultBindings.map(binding => binding.result.resultId));
  for (const gap of input.currentView?.currentGap?.assessmentGaps ?? []) {
    for (const ref of [...(gap.reusableEvidenceRefs ?? []), ...(gap.evidenceConcerns ?? [])
      .flatMap(concern => [...concern.evidenceRefs, ...concern.affectedEvidenceRefs])]) requiredRefs.add(ref);
  }
  for (const [id, entry] of byId) {
    if (requiredRefs.has(id) || entry.result.resultRef && requiredRefs.has(entry.result.resultRef.resultId)) required.add(id);
  }
  // Reasoning is provider continuation, not a property of the tool's evidence.
  // Derive semantic membership identically for thinking and non-thinking models.
  const candidates = new Set(batches.filter(batch => inScope(batch.assistant.executionHistoryBasis?.identity)
    && batch.assistant.executionHistoryBasis?.identity.planId && batch.assistant.executionHistoryBasis.identity.stepId
    && batch.results.every(result => result.name !== "load_skill"
      && ["read", "write"].includes(batch.assistant.executionHistoryBasis!.toolEffects[result.name])
      && result.executionOutcome?.invocationStatus === "completed"
      && ["succeeded", "failed"].includes(result.executionOutcome.operationStatus ?? "")
      && (batch.assistant.executionHistoryBasis!.toolEffects[result.name] !== "write" || result.executionOutcome.operationStatus === "succeeded")
      && byId.has(result.toolCallId)))
    .flatMap(batch => batch.results.map(result => result.toolCallId)));
  // A current item's provenance must remain usable, not just a model's copy
  // of a value. Carry retires inactive detail; current dependencies keep exact
  // bounded content. Large dependencies retain their native read lifecycle.
  const carriedDetail = new Set([...absorbed].filter(id => !required.has(id)));
  const frontier = records.checkpoints.filter(checkpoint => inScope(checkpoint.basis?.identity)).at(-1);
  const unconsumed = input.retainUnconsumedEffects
    ? new Set(frontier?.toolCalls.filter(call => frontier.basis?.toolEffects[call.name] === "write"
      || input.retainUnconsumedReads && frontier.basis?.toolEffects[call.name] === "read").map(call => call.id)) : undefined;
  const requiresNativeReasoning = (batch: Exchange) => batch.assistant.reasoningContent !== undefined
    && input.reasoningHistoryPolicy !== "releasable";
  const nativeRequired = new Set([
    ...(unconsumed ?? []),
    ...batches.filter(batch => input.releaseNativeExchanges === false || requiresNativeReasoning(batch))
      .flatMap(batch => batch.results.map(result => result.toolCallId)),
  ]);
  // Split only a pure, complete read batch identical to the checkpoint. A
  // message-only host, prose or provider reasoning keeps atomic semantics.
  const independentReads = new Set<string>();
  const nativeCounts = new Map<string, number>();
  for (const message of input.messages) if (message.role === "tool") {
    nativeCounts.set(message.toolCallId, (nativeCounts.get(message.toolCallId) ?? 0) + 1);
  }
  const domainCovered = new Set<string>();
  const replaced = new Map<string, { calls: string[]; targets: string[] }>();
  const eligible = new Set<string>();
  const capacityReads = new Set<string>();
  const gap = input.currentView?.currentGap;
  const evidence = input.currentView?.evidence;
  const pinnedCalls = new Set([
    ...(input.currentView?.workProducts.deliveryTargets ?? []).map(target => target.observedByToolCallId),
    ...(evidence?.sourceEvidence ?? []).flatMap(source => source.evidenceToolCallIds),
    ...(evidence?.evidenceDecision?.assessmentBlockers ?? []).flatMap(blocker => blocker.sourceToolCallIds),
    evidence?.pendingComputation?.toolCallId,
  ]);
  const pinnedResults = new Set([...(gap?.unreadResultRefs ?? []).map(ref => ref.resultId),
    ...(gap?.verifiedNoMatches ?? []).flatMap(match => match.resultIds)]);
  const knownResults = new Set(records.observations.flatMap(entry => entry.resultRef ? [entry.resultRef.resultId] : []));
  const duplicateResults = new Set<string>();
  const observed = new Set<string>();
  if (input.domainCovered?.size || input.domainReplacements?.size || input.rereadableFrontier?.size) for (const entry of records.observations) {
    const ref = entry.resultRef ?? parseRuntimeResultRef(json(entry.content)?.resultRef);
    if (!ref) continue;
    if (observed.has(ref.resultId)) duplicateResults.add(ref.resultId);
    observed.add(ref.resultId);
  }
  for (const batch of batches) {
    const assistant = batch.assistant;
    const checkpoint = byId.get(batch.results[0].toolCallId)?.checkpoint;
    if (!input.records || !input.releaseNativeExchanges || assistant.content.trim() || !checkpoint
      || checkpoint.content || checkpoint.toolCalls.length !== batch.results.length
      || !inScope(checkpoint.basis?.identity)
      || batch.results.some(result => nativeCounts.get(result.toolCallId) !== 1)
      || !batch.results.every(result => byId.get(result.toolCallId)?.checkpoint === checkpoint
        && candidates.has(result.toolCallId) && checkpoint.basis?.toolEffects[result.name] === "read")
      || !assistant.toolCalls!.every((call,i) => checkpoint.toolCalls[i].id === call.id
        && checkpoint.toolCalls[i].name === call.name
        && observationHash(checkpoint.toolCalls[i].arguments) === observationHash(call.arguments))) continue;
    if (assistant.reasoningContent === undefined && batch.results.length > 1 &&
      batch.results.every(result => {
        const entry = byId.get(result.toolCallId)!.result;
        if (entry.resultRef) return true;
        const value = json(entry.content);
        const source = parseRuntimeResultRef(value?.sourceResultRef);
        return parseRuntimeResultRef(value?.resultRef) || source && knownResults.has(source.resultId)
          && successfulObservation({ ...entry, ...entry.executionOutcome });
      })) {
      for (const result of batch.results) independentReads.add(result.toolCallId);
    }
    for (const result of batch.results) {
      const id = result.toolCallId;
      const owner = byId.get(id)!;
      const identity = owner.checkpoint.basis?.identity;
      const current = input.currentView?.identity;
      const receipt = owner.result.toolReceipt;
      const presentedAt = input.rereadableFrontier?.get(id);
      const capacityCandidate = presentedAt !== undefined && presentedAt > checkpoint.position
        && batch.results.length === 1 && assistant.reasoningContent === undefined
        && identity?.planVersion !== undefined && identity.canonicalState?.revision === current?.canonicalState?.revision
        && owner.result.resultRef && !pinnedResults.has(owner.result.resultRef.resultId)
        && !pinnedCalls.has(id) && assistant.executionHistoryBasis?.toolEffects[result.name] === "read"
        && !input.domainCovered?.has(id) && !input.domainReplacements?.has(id)
        && !input.currentView?.currentGap?.assessmentGaps.some(gap => gap.status === "open" && !gap.reusableEvidenceRefs?.length
          && !gap.evidenceConcerns?.length)
        && !unresolvedRejections.size && !input.domainReasons?.has(id)
        && !gap?.receipts.failedEvidenceKinds.length && !evidence?.recentActionableDiagnostic
        && JSON.stringify(result.toolReceipt) === JSON.stringify(receipt);
      if ((capacityCandidate || input.domainCovered?.has(id) || input.domainReplacements?.has(id)) && !nativeRequired.has(id) && !required.has(id)
        && identity?.canonicalState !== undefined && identity.canonicalState.intentId === current?.canonicalState?.intentId
        && identity.canonicalState.stateId === current?.canonicalState?.stateId
        && identity.planVersion === current?.planVersion && identity.planId === current?.planId && identity.stepId === current?.stepId
        && !result.isError && !owner.result.isError && owner.result.executionOutcome?.operationStatus === "succeeded"
        && result.executionOutcome?.operationStatus === "succeeded"
        && receipt?.output?.continuation?.state !== "pending" && !receipt?.output?.error
        && receipt?.protocolStatus !== "invalid" && !receipt?.statusConflicts?.length
        && result.name === owner.result.name && owner.result.resultRef && !duplicateResults.has(owner.result.resultRef.resultId)
        && (!receipt?.result || receipt.result.ref.resultId === owner.result.resultRef.resultId)) {
        if (capacityCandidate) capacityReads.add(id);
        if (input.domainCovered?.has(id) || input.domainReplacements?.has(id)) eligible.add(id);
        if (input.domainCovered?.has(id) && receipt?.output?.content?.completeness !== "unknown") domainCovered.add(id);
      }
    }
  }
  // Replacements must be later decisions, never a parallel sibling or the same
  // call. All uses of one original share a single transport decision.
  for (const [id,binding] of input.domainReplacements ?? []) {
    const original = byId.get(id);
    if (!eligible.has(id) || !original || !binding.calls.length || !binding.calls.every(call => {
      const next = byId.get(call);
      return domainCovered.has(call) && next && next.checkpoint.position > Math.max(original.result.position, original.checkpoint.position)
        && (next.checkpoint.toolCalls.length === 1 || independentReads.has(call));
    })) continue;
    replaced.set(id,binding);
  }
  // A rejected handoff must not fall through to a weaker observation, a
  // model carry, or budget pruning. Re-evaluate on every assembly.
  const domainClaims = new Set([...(input.domainReasons?.keys() ?? []), ...(input.domainCovered ?? []),
    ...(input.domainReplacements?.keys() ?? [])]);
  // A control receipt must survive a model carry or coalescing. Neither
  // substitutes for the independently verified transport decision.
  const blockedReads = new Set(records.observations.filter(entry =>
    entry.toolReceipt?.output?.continuation?.state === "blocked").map(entry => entry.toolCallId));
  for (const id of new Set([...domainClaims, ...blockedReads])) {
    absorbed.delete(id);
    carriedDetail.delete(id);
    resolvedEvidence.delete(id);
    if (domainClaims.has(id) && !domainCovered.has(id) && !replaced.has(id)) {
      capacityReads.delete(id);
      nativeRequired.add(id);
      required.add(id);
    }
  }
  const exact = deriveCurrentEvidence({ records, currentView: input.currentView, candidates, carried: carriedDetail, resolved: resolvedEvidence, required,
    domainCovered: new Set([...domainCovered, ...replaced.keys()]), domainClaims, independentReads, capacityReads,
    releaseConsumedReads: input.releaseNativeExchanges ? input.releaseConsumedReads : false,
    nativeToolCallIds: nativeRequired,
    materialize: input.materializeObservations === true,
    maxCharacters: input.evidenceBudgetCharacters, maxEntryCharacters: input.evidenceEntryCharacters });
  for (const id of required) if (exact.nativeFallback.has(id)) absorbed.delete(id);
  const transferred = new Set([...absorbed, ...exact.materialized]);
  const semanticallyAccounted = new Set([...absorbed, ...exact.current, ...exact.historical]);
  const releasable = batches.filter(batch => input.releaseNativeExchanges !== false && !requiresNativeReasoning(batch)
    && inScope(batch.assistant.executionHistoryBasis?.identity)
    && batch.results.every(result => transferred.has(result.toolCallId)
      && result.name !== "load_skill"
      && ["read", "write"].includes(batch.assistant.executionHistoryBasis!.toolEffects[result.name])
      && result.executionOutcome?.invocationStatus === "completed"
      && ["succeeded", "failed"].includes(result.executionOutcome.operationStatus ?? "")
      // A failed write can have partial or unknown effects even after invocation completes.
      && (batch.assistant.executionHistoryBasis!.toolEffects[result.name] !== "write" || result.executionOutcome.operationStatus === "succeeded")));
  // Counts/sizes only: no private reasoning, tool arguments or evidence bodies.
  // Reasons explain the projection; they never authorize a retry or release.
  const releasedBatches = new Set(releasable);
  const retainedReasons: Record<string, number> = {};
  const retainedBatches = batches.filter(batch => !releasedBatches.has(batch));
  for (const batch of retainedBatches) {
    const reason = input.releaseNativeExchanges === false ? "native_release_unavailable"
      : requiresNativeReasoning(batch) ? "reasoning_continuation_required"
      : batch.results.some(result => unconsumed?.has(result.toolCallId)) ? "effect_first_consumption"
      : batch.results.some(result => !candidates.has(result.toolCallId)) ? "ineligible_exchange"
      : "evidence_not_transferred";
    retainedReasons[reason] = (retainedReasons[reason] ?? 0) + 1;
  }
  const archived = new Set(releasable.flatMap(batch => batch.results.map(result => result.toolCallId)));
  for (const id of independentReads) if (transferred.has(id) && !nativeRequired.has(id)) archived.add(id);
  const retainedMembers: Record<string, number> = {};
  for (const batch of retainedBatches) for (const result of batch.results) {
    const id = result.toolCallId;
    if (archived.has(id)) continue;
    const reason = !candidates.has(id) ? "ineligible" : input.domainReasons?.get(id) ?? exact.reasons.get(id) ??
      (!byId.get(id)?.result.resultRef ? "no_result_ref" : "identity_or_atomic_sibling");
    retainedMembers[reason] = (retainedMembers[reason] ?? 0) + 1;
  }
  const protectedNativeReads = new Set<string>();
  for (const batch of retainedBatches) {
    const split = batch.results.some(result => archived.has(result.toolCallId));
    for (const result of batch.results) {
      const id = result.toolCallId;
      if (!archived.has(id) && (split || domainClaims.has(id) || blockedReads.has(id) || exact.reasons.get(id) === "partial_without_coverage")) protectedNativeReads.add(id);
    }
  }
  const transportDiagnostics = {
    retainedMembers,
    capacityReleasedReads: [...capacityReads].filter(id => archived.has(id)).length,
    ...(domainClaims.size ? {
      domainDecisions: [...domainClaims].slice(0, 32).map(id => ({
        callHash: createHash("sha256").update(id).digest("hex"),
        reason: !archived.has(id) ? input.domainReasons?.get(id) ?? (required.has(id) ? "dependency_or_protocol" : "atomic_sibling")
          : replaced.has(id) ? "all_uses_replaced" : "exact_transfer",
        ...(replaced.has(id) ? { useCount: replaced.get(id)!.calls.length } : {}),
      })),
      omittedDomainDecisions: Math.max(0, domainClaims.size - 32),
      contextReplaced: [...replaced.keys()].filter(id => archived.has(id)).length,
    } : {}),
    domainTransferred: [...domainCovered].filter(id => archived.has(id)).length,
    splitMembers: retainedBatches.flatMap(batch => batch.results).filter(result => archived.has(result.toolCallId)).length,
    retainedReasons,
    nativeReasoningCharacters: retainedBatches.reduce((sum, batch) => sum + (batch.assistant.reasoningContent?.length ?? 0), 0),
    nativeToolResultCharacters: retainedBatches.reduce((sum, batch) => sum + batch.results.reduce((size, result) => size + (archived.has(result.toolCallId) ? 0 : result.content.length), 0), 0),
    materializedResultCharacters: exact.entries.reduce((sum, entry) => sum + entry.result.length, 0),
  };
  const anchor = semanticSource === "legacy_messages" ? undefined : records.observations.flatMap(result => {
    const ref = result.resultRef ?? parseRuntimeResultRef(json(result.content)?.resultRef);
    const identity = byId.get(result.toolCallId)?.checkpoint.basis?.identity;
    return ref && identity && inScope(identity) && identity.planId && identity.stepId
      ? [{ anchor: ref, runId: input.runId, planId: identity.planId, stepId: identity.stepId }] : [];
  })[0];
  // Retention protects history even when a terminal receipt leaves no recovery decision.
  const unsafeEffectToolCallIds = new Set(records.observations.filter(result => {
    const effect = byId.get(result.toolCallId)?.checkpoint.basis?.toolEffects[result.name];
    return effect === undefined || effect === "unknown" || result.executionOutcome?.operationStatus === "unknown"
      || result.executionOutcome?.invocationStatus === "failed"
      || effect === "write" && result.executionOutcome?.operationStatus !== "succeeded";
  }).map(result => result.toolCallId));

  const neededReferences = new Set([...required, ...exact.entries.map(entry => entry.toolCallId),
    ...domainCovered, ...replaced.keys(),
    ...records.observations.filter(result => !transferred.has(result.toolCallId)).map(result => result.toolCallId)]);
  const evidenceReferences = records.observations.flatMap((result, index) => neededReferences.has(result.toolCallId)
    && inScope(byId.get(result.toolCallId)?.checkpoint.basis?.identity)
    && !byId.has(`@e${index + 1}`)
    ? [{ ref: `@e${index + 1}`, toolCallId: result.toolCallId,
      ...(result.resultRef ? { resultId: result.resultRef.resultId } : {}) }] : []);
  const scopedCheckpoints = records.checkpoints.filter(checkpoint => inScope(checkpoint.basis?.identity));
  const latest = scopedCheckpoints.at(-1);
  const invocationKey = (call: import("./contracts.ts").ModelToolCall, checkpoint: typeof scopedCheckpoints[number]) =>
    observationHash([call.name, toolCallWithoutDecisionContext(call, new Set(checkpoint.basis?.contextArgumentTools ?? [])).arguments]);
  const previousInvocations = new Map<string, { count: number; result: typeof records.observations[number] }>();
  if (latest) for (const checkpoint of scopedCheckpoints) {
    if (checkpoint.position >= latest.position || checkpoint.basis?.identity.planVersion !== latest.basis?.identity.planVersion) continue;
    for (const call of checkpoint.toolCalls) {
      const result = byId.get(call.id)?.result;
      if (!result || result.position >= latest.position || owners.get(call.id)?.length !== 1) continue;
      const key = invocationKey(call, checkpoint), previous = previousInvocations.get(key);
      previousInvocations.set(key, { count: (previous?.count ?? 0) + 1, result });
    }
  }
  const latestCommittedAction = latest === undefined ? undefined : {
    checkpointOrdinal: scopedCheckpoints.length,
    toolCalls: latest.toolCalls.map(call => {
      const result = byId.get(call.id)?.result;
      const previous = previousInvocations.get(invocationKey(call, latest));
      return { toolCallId: call.id, toolName: call.name,
        arguments: toolCallWithoutDecisionContext(call, new Set(latest.basis?.contextArgumentTools ?? [])).arguments,
        ...(result?.resultRef ? { resultRef: result.resultRef } : {}),
        invocationStatus: result?.executionOutcome?.invocationStatus ?? "unknown",
        operationStatus: result?.executionOutcome?.operationStatus ?? "unknown",
        receipt: result ? "committed" as const : "missing" as const,
        ...(previous ? { priorMatchingInvocation: { count: previous.count, toolCallId: previous.result.toolCallId,
          ...(previous.result.resultRef ? { resultRef: previous.result.resultRef } : {}),
          invocationStatus: previous.result.executionOutcome?.invocationStatus ?? "unknown",
          operationStatus: previous.result.executionOutcome?.operationStatus ?? "unknown",
          sourceEquivalence: "not_established" as const } } : {}) };
    }),
  };
  const pendingToolCallIds = records.observations
    .filter(result => !semanticallyAccounted.has(result.toolCallId))
    .map(result => result.toolCallId);
  const observationFacts = new Map(records.observations.flatMap(result => {
    const checkpoint = byId.get(result.toolCallId)?.checkpoint;
    const call = checkpoint?.toolCalls.find(candidate => candidate.id === result.toolCallId);
    return checkpoint && call && inScope(checkpoint.basis?.identity)
      ? [[result.toolCallId, observationFact({ ...result, ...result.executionOutcome })] as const]
      : [];
  }));
  const evidenceFacts = exact.inventory.flatMap(entry => {
    const fact = observationFacts.get(entry.toolCallId);
    return fact === undefined ? [] : [{ ...fact, disposition: entry.disposition }];
  });
  const contextItems = active.map(item => ({
    category: item.category,
    text: item.text,
    scope: item.scope,
    certainty: item.certainty,
    ...(item.version === undefined ? {} : { version: item.version }),
    evidence: semanticSet(item.evidence.flatMap(ref => {
      const fact = observationFacts.get(ref.toolCallId);
      return fact === undefined ? [] : [fact];
    })),
  }));
  const decisionFact = (decision: NonNullable<DecisionWorkingSet["currentDecision"]>) => ({
    target: decision.target,
    progress: decision.progress,
    remaining: decision.remaining,
    purpose: decision.purpose,
    outcome: decision.outcome,
    ...(decision.inputResults === undefined ? {} : { inputResults: semanticSet(decision.inputResults) }),
    evidence: semanticSet(decision.evidence.flatMap(ref => {
      const fact = observationFacts.get(ref.toolCallId);
      return fact === undefined ? [] : [fact];
    })),
  });
  // The basis is semantic rather than journal-shaped. Publication/call IDs,
  // revisions, occurrence counts and source positions remain available for
  // audit/navigation, but cannot manufacture evidence progress. Rejected
  // optional metadata is diagnostic and likewise does not change the basis.
  const semanticBasis = {
    source: semanticSource,
    items: semanticSet(contextItems),
    ...(currentDecision ? { currentDecision: decisionFact(currentDecision) } : {}),
    ...(parallelDecisions?.length ? { parallelDecisions: semanticSet(parallelDecisions.map(decisionFact)) } : {}),
    evidence: semanticSet(evidenceFacts),
    pendingObservations: semanticSet(pendingToolCallIds.flatMap(id => {
      const fact = observationFacts.get(id);
      return fact === undefined ? [] : [fact];
    })),
  };
  const semanticBasisDigest = semanticHash(semanticBasis).slice(0, 24);
  // Historical/current membership, prose, call count and output publication
  // cannot create a new observation for an evidence-dependent rejection.
  const observationBasisDigest = observationBasis(records.observations.filter(result =>
    inScope(byId.get(result.toolCallId)?.checkpoint.basis?.identity))
    .map(result => ({ ...result, ...result.executionOutcome })));
  const referenceIdentity = input.currentView?.identity ?? latest?.basis?.identity;
  const evidenceReferenceScope = referenceIdentity?.planId && referenceIdentity.stepId ? {
    runId: input.runId, planId: referenceIdentity.planId, stepId: referenceIdentity.stepId,
  } : undefined;
  // Legacy hosts can supply more than one leaf in a transcript. Even when
  // source bytes match, consumed windows do not cross a leaf/revision grant.
  const coverageScopes = new Map<string, { scope: { runId: string; planId: string; stepId: string; planVersion?: number }; observations: CommittedDecisionRecords["observations"][number][] }>();
  for (const entry of byId.values()) {
    const identity = entry.checkpoint.basis?.identity;
    if (!identity || !inScope(identity) || !identity.planId || !identity.stepId) continue;
    const scope = { runId: identity.runId, planId: identity.planId, stepId: identity.stepId, planVersion: identity.planVersion };
    const key = JSON.stringify(scope);
    const group = coverageScopes.get(key) ?? { scope, observations: [] as CommittedDecisionRecords["observations"][number][] };
    group.observations.push(entry.result); coverageScopes.set(key, group);
  }
  // Explicit Runtime Result handoffs authorize selected historical reads for
  // this leaf's navigation state. They do not import sibling/model declarations
  // or reinterpret an old permission scope as the new one.
  const coveredCalls = new Set([...coverageScopes.values()].flatMap(group => group.observations.map(entry => entry.toolCallId)));
  const boundIds = new Set(input.currentView?.contract.resultBindings.map(binding => binding.result.resultId) ?? []);
  const handedOff = records.observations.filter(entry => !coveredCalls.has(entry.toolCallId) && entry.resultRef && boundIds.has(entry.resultRef.resultId)
    && (successfulObservation({ ...entry, ...entry.executionOutcome })?.request?.sourceScope as { runId?: string } | undefined)?.runId === input.runId);
  if (handedOff.length && referenceIdentity?.planId && referenceIdentity.stepId) {
    const scope = { runId: input.runId, planId: referenceIdentity.planId, stepId: referenceIdentity.stepId, planVersion: referenceIdentity.planVersion };
    coverageScopes.set("explicit_result_handoff", { scope, observations: handedOff });
  }
  // Bound the prompt frontier across authorization/revision groups as well;
  // older exact selections remain in authorized history/Results.
  let remainingReadSelections = 32;
  const jsonReadState = [...coverageScopes.values()].reverse().flatMap(group => {
    if (!remainingReadSelections) return [];
    const frontier = deriveJsonReadSelections(group.observations, input.currentView?.workProducts.objects, group.scope);
    if (!frontier.selections.length) return [];
    const selections = frontier.selections.slice(-remainingReadSelections);
    remainingReadSelections -= selections.length;
    return [{ ...frontier, selections, historicalSelectionCount: frontier.historicalSelectionCount + frontier.selections.length - selections.length }];
  }).reverse();
  const readDiagnostics = new Map<string, { toolCallId: string; diagnostic: ResultReadDiagnostic }>();
  for (const observation of records.observations) {
    if (!observation.isError || !inScope(byId.get(observation.toolCallId)?.checkpoint.basis?.identity)) continue;
    const diagnostic = resultReadDiagnosticFromContent(observation.content);
    if (!diagnostic) continue;
    const key = JSON.stringify(resultReadFailureSelection(diagnostic));
    readDiagnostics.delete(key);
    readDiagnostics.set(key, { toolCallId: observation.toolCallId, diagnostic });
  }
  const diagnosticsWithCorrections = [...readDiagnostics.values()].map(entry => {
    const error = records.observations.find(item => item.toolCallId === entry.toolCallId)!;
    const corrected = records.observations.find(item => {
      if (item.position <= error.position || item.isError || item.name !== "read_result"
        || !inScope(byId.get(item.toolCallId)?.checkpoint.basis?.identity)) return false;
      const result = json(item.content), source = record(result?.source), ref = record(result?.sourceResultRef);
      return result?.schema === "agentloop.resultRead/v1" && ref?.resultId === entry.diagnostic.resultId
        && source?.version === entry.diagnostic.version && source?.view === entry.diagnostic.view
        && result?.pointer === entry.diagnostic.suggestedRead?.arguments.pointer;
    });
    return { ...entry, ...(corrected ? { correctionObserved: { toolCallId: corrected.toolCallId, scope: "partial_selection_only" as const } } : {}) };
  });
  let diagnosticBudget = 12000;
  const recentResultReadDiagnostics = diagnosticsWithCorrections.slice(-8).reverse().filter(entry => {
    const size = JSON.stringify(entry).length;
    if (size > diagnosticBudget) return false;
    diagnosticBudget -= size; return true;
  }).reverse();
  const jsonReadCoverage = [...coverageScopes.values()].flatMap(group => deriveJsonReadCoverage(group.observations, input.currentView?.workProducts.objects, group.scope));
  const synthesisRequested = latest !== undefined && latest.position === records.synthesisCheckpointPosition
    && latest.toolCalls.every(call => byId.get(call.id)?.checkpoint === latest);
  const progress = input.currentView === undefined ? undefined : deriveProgressView(input.currentView,
    pendingToolCallIds, synthesisRequested, exact.entries);
  return {
    history: anchor,
    transportDiagnostics, protectedNativeReads, replaced, domainClaims, capacityReads,
    reconciledToolCallIds: absorbed,
    materializedToolCallIds: exact.materialized,
    historicalToolCallIds: exact.historical,
    unsafeEffectToolCallIds,
    items: active, allItems: [...items.values()], rejections, archived,
    messages: omitTransferredCalls(input.messages, archived),
    view: {
      ...(recentResultReadDiagnostics.length ? { recentResultReadDiagnostics } : {}),
      schema: "agentloop.decisionWorkingSet/v1" as const, ...(jsonReadCoverage.length ? { jsonReadCoverage } : {}), ...(jsonReadState.length ? { jsonReadState } : {}), items: active, semanticSource, semanticBasisDigest, observationBasisDigest,
      ...(progress === undefined ? {} : { progress }),
      ...(latestCommittedAction ? { latestCommittedAction } : {}),
      ...(input.materializeObservations ? { currentEvidence: exact.entries } : {}),
      evidenceInventory: exact.inventory,
      historicalItemCount: acceptedUpdateCount - active.length, absorbedExchangeCount: releasable.length,
      retainedExchangeCount: batches.length - releasable.length, rejectionCount: rejections.length,
      ...(currentDecision ? { currentDecision } : {}),
      ...(parallelDecisions?.length ? { parallelDecisions } : {}),
      historicalObservationCount: exact.historical.size,
      materializedObservationCount: exact.materialized.size,
      pendingToolCallIds,
      evidenceReferences,
      ...(evidenceReferenceScope ? { evidenceReferenceScope } : {}),
      rejectedUpdates: [...unresolvedRejections.values()],
      gaps: [
        ...(semanticSource === "legacy_messages" ? ["Semantic projection is degraded because committed decision events were not supplied. Native history is retained; this projection cannot authorize release or assessment pruning."] : []),
        ...(unresolvedRejections.size ? ["Context proposals were not applied. Retained current items and original observations remain available. These metadata diagnostics are not canonical task gaps and require no extra turn or history read merely to clear them. Do not rely on rejected claims."] : []),
      ],
    } satisfies DecisionWorkingSet,
  };
}
export function currentActionDecisions(view?: Pick<DecisionWorkingSet, "currentDecision" | "parallelDecisions">): readonly NonNullable<DecisionWorkingSet["currentDecision"]>[] {
  return [...(view?.parallelDecisions ?? []), ...(view?.currentDecision ? [view.currentDecision] : [])];
}

/** Model projection only. Preserve the public/audit view and exact pre-action
 * wording while preventing it from masquerading as the current task backlog. */
export function projectDecisionWorkingSetForPrompt(view: DecisionWorkingSet) {
  const { currentDecision: _current, parallelDecisions: _parallel, ...state } = view;
  // Keep the full observation on its evidence entry. Inventory is an index,
  // not a second copy of request arguments, dependency lists and selectors.
  const evidenceInventory = view.evidenceInventory.map(({ runtimeObservation, transportResidency, ...entry }) => ({
    ...entry, ...(entry.domainSelections?.length ? { exactSelectionCarrier: "runtime_domain_context" }
      : transportResidency ? { transportResidency } : {}),
    ...(runtimeObservation?.signature ? { signature: runtimeObservation.signature,
      sourceScope: runtimeObservation.request?.sourceScope, acquisition: runtimeObservation.acquisition } : {}),
  }));
  return { ...state, evidenceInventory, actionHistory: currentActionDecisions(view).map(decision => ({
    beforeExecution: { authority: decision.authority, target: decision.target, progress: decision.progress,
      remaining: decision.remaining, purpose: decision.purpose, disposition: decision.disposition,
      evidence: decision.evidence, ...(decision.inputResults === undefined ? {} : { inputResults: decision.inputResults }),
      basedOn: decision.source.identity },
    afterExecution: { toolCallId: decision.source.toolCallId, toolName: decision.source.toolName,
      ...(decision.source.result === undefined ? {} : { result: decision.source.result }), outcome: decision.outcome,
      ...(decision.priorMatchingSuccess === undefined ? {} : { priorMatchingSuccess: decision.priorMatchingSuccess }) },
  })) };
}

function deriveProgressView(
  current: CurrentDecisionView,
  pendingToolCallIds: readonly string[],
  synthesisRequested: boolean,
  evidence: readonly CurrentEvidence[],
): NonNullable<DecisionWorkingSet["progress"]> {
  const awaitingReview = current.currentGap.assessmentGaps.some(gap => !current.currentGap.repairInProgressGapIds.includes(gap.id));
  const state = current.candidateReadiness.blockedBy.includes("recovery_decision") ? "recovery_required"
    : awaitingReview ? "review_required"
      : synthesisRequested ? "repeated_observation"
        : current.candidateReadiness.readyForAssessment ? "ready_for_assessment" : "continue";
  return {
    schema: "agentloop.progressView/v1",
    state,
    currentWork: { stepId: current.identity.stepId },
    evidence: {
      projectedResultRefs: evidence.map(item => item.resultRef.resultId),
      boundResultRefs: current.contract.resultBindings.map(binding => binding.result.resultId),
      unreadResultCount: current.currentGap.unreadResultRefs.length,
      pendingToolCallCount: pendingToolCallIds.length,
      assessmentGapCount: current.currentGap.assessmentGaps.length,
      missingEvidenceKinds: current.currentGap.receipts.missingRequiredEvidenceKinds,
    },
  };
}
function hash(value: string): string { return createHash("sha256").update(value).digest("hex").slice(0, 24); }
function semanticHash(value: unknown): string {
  const encoded = JSON.stringify(value, (_key, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => left.localeCompare(right, "en")))
      : entry);
  return createHash("sha256").update(encoded ?? "undefined").digest("hex");
}
function semanticSet<T>(values: readonly T[]): readonly T[] {
  const unique = new Map(values.map(value => [semanticHash(value), value]));
  return [...unique.entries()].sort(([left], [right]) => left.localeCompare(right, "en")).map(([, value]) => value);
}
function record(value: unknown): Record<string, unknown> | undefined { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function json(value: string): Record<string, unknown> | undefined { try { return record(JSON.parse(value)); } catch { return undefined; } }
function text(value: unknown, max: number): value is string { return typeof value === "string" && value.trim().length > 0 && value.length <= max; }
function strings(value: unknown, max: number): value is string[] { return Array.isArray(value) && value.length <= max && value.every(id => text(id, 200)); }
function observationRef(result: CommittedDecisionRecords["observations"][number]): RuntimeResultRef | undefined {
  return result.resultRef ?? parseRuntimeResultRef(json(result.content)?.resultRef);
}
