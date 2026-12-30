import type { CommittedDecisionRecords } from "./committed-decision-records.ts";
import type { CurrentDecisionView } from "./current-decision-view.ts";
import { parseRuntimeResultRef, type RuntimeResultRef } from "./runtime-result.ts";
import { projectObservationResult, successfulObservation, parseRuntimeObservation, unknownObservation, type RuntimeObservation } from "./observation-identity.ts";

/** Exact committed observations, not model assertions or another fact store. */
export interface CurrentEvidence {
  readonly toolReceipt?: import("./tool-output-protocol.ts").ToolReceipt;
  readonly identityIntegrity?: "verified" | "unknown";
  readonly runtimeObservation?: RuntimeObservation;
  /** Complete lineage stays in the immutable events; bounded endpoints here. */
  readonly lineage?: { readonly count: number; readonly first: ObservationLineage; readonly latest: ObservationLineage };
  readonly toolCallId: string;
  readonly toolName: string;
  readonly resultRef: RuntimeResultRef;
  readonly arguments: unknown;
  readonly assistantStatement?: string;
  readonly result: string;
  readonly executionOutcome: CommittedDecisionRecords["observations"][number]["executionOutcome"];
  readonly occurrences: number;
}
interface ObservationLineage {
  readonly toolCallId: string;
  readonly resultRef: RuntimeResultRef;
  readonly acquisition?: RuntimeObservation["acquisition"];
  readonly publication?: RuntimeObservation["publication"];
}

/** Provider-independent identity of an observation in the current semantic
 * basis. Exact bodies remain in CurrentEvidence or native transport. */
export interface CurrentEvidenceInventoryEntry {
  /** Control facts survive retirement of carried prose/data; never a model summary. */
  readonly toolReceipt?: import('./tool-output-protocol.ts').ToolReceipt;
  /** Bodies retired from the input remain exact in the authorized Result. */
  readonly transportResidency?: "durable_history";
  /** Transport explanation only. Never promotes process records to current output evidence. */
  readonly replacedBy?: readonly string[];
  /** Exact mappings within the current request, not persistent reader aliases. */
  readonly domainSelections?: readonly { version: string; selection: string; contentPointer: string }[];
  readonly identityIntegrity?: "verified" | "unknown";
  readonly runtimeObservation?: RuntimeObservation;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly resultRef: RuntimeResultRef;
  readonly resultCharacters: number;
  readonly executionOutcome: CommittedDecisionRecords["observations"][number]["executionOutcome"];
  readonly occurrences: number;
  readonly disposition: "current" | "historical";
}

/** Default evidence lifecycle. Only identity/version/equality, never relevance
 * guesses, are sufficient to retire content without a semantic declaration.
 */
export function deriveCurrentEvidence(input: {
  readonly records: CommittedDecisionRecords;
  readonly currentView?: CurrentDecisionView;
  readonly candidates: ReadonlySet<string>;
  readonly carried: ReadonlySet<string>;
  /** Existing accepted item-resolution lifecycle, reconstructed from commits. */
  readonly resolved?: ReadonlySet<string>;
  readonly required: ReadonlySet<string>;
  /** Transport may retain exact bodies natively while semantic membership is
   * still derived. This flag never changes inventory or historical status. */
  readonly materialize?: boolean;
  /** Worst-case character budget; oversized bodies remain in native transport. */
  readonly maxCharacters?: number;
  /** Large explicit reads keep the existing native read-window lifecycle. */
  readonly maxEntryCharacters?: number;
  /** Keep the unconsumed call/result exchange in Provider-native order. */
  readonly nativeToolCallIds?: ReadonlySet<string>;
  /** Capacity projection only, with an authorized durable history reader. */
  readonly releaseConsumedReads?: boolean | ReadonlySet<string>;
  /** Independent proof for complete, presented reads with no continuation action. */
  readonly capacityReads?: ReadonlySet<string>;
  readonly domainCovered?: ReadonlySet<string>;
  /** Preserve each claimed lineage even when observation signatures coincide. */
  readonly domainClaims?: ReadonlySet<string>;
  readonly independentReads?: ReadonlySet<string>;
}) {
  const entries = new Map<string, CurrentEvidence>();
  const owners = new Map<string, CommittedDecisionRecords["checkpoints"][number]>();
  const identities = new Map<string, number>();
  const materialized = new Set<string>();
  const historical = new Set<string>();
  const nativeFallback = new Set<string>();
  const retired = new Set<string>();
  const incompleteView = new Set<string>();
  const observations = new Map(input.records.observations.map(observation => [observation.toolCallId, observation]));
  const lastCheckpointPosition = Math.max(-1, ...input.records.checkpoints.map(checkpoint => checkpoint.position));
  for (const checkpoint of input.records.checkpoints) for (const call of checkpoint.toolCalls) owners.set(call.id, checkpoint);
  for (const observation of input.records.observations) {
    const ref = observation.resultRef ?? parseRuntimeResultRef(parse(observation.content)?.resultRef);
    if (ref) identities.set(ref.resultId, (identities.get(ref.resultId) ?? 0) + 1);
  }
  for (const observation of input.records.observations) {
    if (!input.candidates.has(observation.toolCallId)) continue;
    // Carried successful detail keeps its existing retirement behavior. Only
    // unresolved control boundaries need an exact historical inventory entry.
    if (input.carried.has(observation.toolCallId) && !observation.isError
      && observation.executionOutcome?.operationStatus === 'succeeded'
      && !observation.toolReceipt?.output?.continuation
      && !['partial', 'unknown'].includes(observation.toolReceipt?.output?.content?.completeness ?? '')) continue;
    const checkpoint = owners.get(observation.toolCallId)!;
    if (!input.independentReads?.has(observation.toolCallId) && !checkpoint.toolCalls.every(call => {
      const result = observations.get(call.id);
      const ref = result?.resultRef ?? (result ? parseRuntimeResultRef(parse(result.content)?.resultRef) : undefined);
      return input.candidates.has(call.id) && ref && identities.get(ref.resultId) === 1;
    })) continue;
    const call = checkpoint.toolCalls.find(call => call.id === observation.toolCallId)!;
    const value = parse(observation.content);
    const ref = observation.resultRef ?? parseRuntimeResultRef(value?.resultRef);
    // Ambiguous/missing identities never authorize removal of native content.
    if (!ref || identities.get(ref.resultId) !== 1) continue;
    materialized.add(observation.toolCallId);
    if (input.resolved?.has(observation.toolCallId) && !input.required.has(observation.toolCallId)) {
      historical.add(observation.toolCallId);
      continue;
    }
    const observationIdentity = successfulObservation({ ...observation, ...observation.executionOutcome });
    const source = observationIdentity?.request?.dependencies.length === 1 ? observationIdentity.request.dependencies[0] : undefined;
    const current = source && input.currentView?.workProducts.objects.find(object => object.path === source.path);
    // Preserve the immediate observation even if an external change overtook
    // it, and retain explicitly required historical evidence. File deletion
    // alone does not erase earlier read content or resolve a semantic issue.
    const consumed = lastCheckpointPosition > Math.max(checkpoint.position, observation.position);
    // Retire transport residency, never the source Result, semantic identity,
    // current dependencies or an unconsumed observation. The inventory below
    // still describes the observation; history is the exact reread route.
    const continuation = observation.toolReceipt?.output?.continuation;
    const canRetire = continuation === undefined
      ? input.releaseConsumedReads === true || (input.releaseConsumedReads && input.releaseConsumedReads.has(observation.toolCallId))
      : continuation.state === "blocked" && continuation.actions?.length === 0
        && observation.toolReceipt?.output?.content?.completeness === "complete" && input.capacityReads?.has(observation.toolCallId);
    const retireBody = canRetire
      && consumed && !input.required.has(observation.toolCallId)
      && !["partial", "unknown"].includes(observation.toolReceipt?.output?.content?.completeness ?? "")
      && checkpoint.basis?.toolEffects[observation.name] === "read" && observationIdentity !== undefined;
    if (consumed && continuation?.state !== "blocked" && !input.required.has(observation.toolCallId) && !checkpoint.content
      && source && current?.presence === "present" && current.sha256 && source.selection === undefined && current.sha256 !== source.sha256) {
      historical.add(observation.toolCallId);
      continue;
    }
    const args = stripContext(call.arguments);
    // Only a verified observation identity coalesces. Two successful writes are two
    // effects even when they returned identical text. Every changed selector,
    // scope, error, caveat or version produces a distinct entry.
    const scoped = ["partial", "unknown"].includes(observation.toolReceipt?.output?.content?.completeness ?? "");
    const key = observationIdentity && !scoped && continuation?.state !== "blocked" && !input.domainClaims?.has(observation.toolCallId) ? `observation:${observationIdentity.signature}` : observation.toolCallId;
    const previous = entries.get(key);
    if (previous) historical.add(previous.toolCallId);
    const lineage: ObservationLineage = { toolCallId: observation.toolCallId, resultRef: ref,
      acquisition: observationIdentity?.acquisition, publication: observationIdentity?.publication };
    // Selecting every returned field can preserve a partial page exactly
    // (including zero/null/false). Selecting only a checksum cannot. The
    // producer control envelope is independently retained in the receipt.
    const pointers = new Set(observationIdentity?.selections?.filter(s => !s.encoding).map(s => s.pointer));
    if (scoped && (!value || !observationIdentity || !Object.keys(value).every(field =>
      field === "runtimeObservation" && JSON.stringify(value.runtimeObservation) === JSON.stringify(observationIdentity)
      || field === "resultRef" && parseRuntimeResultRef(value.resultRef)?.resultId === ref.resultId
      || field === "toolOutput" && JSON.stringify(value.toolOutput) === JSON.stringify(observation.toolReceipt?.output)
      || pointers.has("") || pointers.has("/" + field.replaceAll("~", "~0").replaceAll("/", "~1"))))) {
      incompleteView.add(observation.toolCallId);
    }
    const projected = observationIdentity && !incompleteView.has(observation.toolCallId)
      ? projectObservationResult({ ...value, resultRef: ref }, input.maxEntryCharacters) : undefined;
    entries.set(key, {
      ...(observation.toolReceipt ? { toolReceipt: observation.toolReceipt } : {}),
      identityIntegrity: observationIdentity ? "verified" : "unknown",
      runtimeObservation: parseRuntimeObservation(observation.runtimeObservation) ?? unknownObservation(),
      ...(observationIdentity ? { runtimeObservation: observationIdentity,
        lineage: { count: (previous?.lineage?.count ?? 0) + 1, first: previous?.lineage?.first ?? lineage, latest: lineage } } : {}),
      toolCallId: observation.toolCallId, toolName: observation.name, resultRef: ref, arguments: args,
      ...(checkpoint.content ? { assistantStatement: checkpoint.content } : {}),
      result: projected ? JSON.stringify(projected) : observation.content, executionOutcome: observation.executionOutcome,
      occurrences: (previous?.occurrences ?? 0) + 1,
    });
    if (input.carried.has(observation.toolCallId) && !input.required.has(observation.toolCallId)) {
      retired.add(observation.toolCallId);
      historical.add(observation.toolCallId);
    }
    if (retireBody) retired.add(observation.toolCallId);
    if (input.domainCovered?.has(observation.toolCallId)) retired.add(observation.toolCallId);
  }
  const inventory: CurrentEvidenceInventoryEntry[] = [...entries.values()].map((entry) => ({
    ...(retired.has(entry.toolCallId) && entry.toolReceipt ? { toolReceipt: entry.toolReceipt } : {}),
    toolCallId: entry.toolCallId,
    identityIntegrity: entry.identityIntegrity,
    toolName: entry.toolName,
    resultRef: entry.resultRef,
    ...(entry.runtimeObservation ? { runtimeObservation: entry.runtimeObservation } : {}),
    resultCharacters: entry.result.length,
    executionOutcome: entry.executionOutcome,
    occurrences: entry.occurrences,
    ...(retired.has(entry.toolCallId) ? { transportResidency: "durable_history" as const } : {}),
    disposition: historical.has(entry.toolCallId) ? "historical" : "current",
  }));
  const current = new Set(inventory.filter(entry => entry.disposition === "current").map(entry => entry.toolCallId));
  let remaining = input.materialize === false ? 0 : input.maxCharacters ?? Number.POSITIVE_INFINITY;
  // Allocate whole transfer units. A failed atomic batch cannot consume any
  // allowance, including when one sibling lacks a durable identity.
  const reasons = new Map<string, string>();
  const groups = new Map<string | number, CurrentEvidence[]>();
  for (const entry of entries.values()) {
    const id = entry.toolCallId;
    if (retired.has(id)) continue;
    const key = input.independentReads?.has(id) ? id : owners.get(id)!.position;
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  for (const [key, group] of groups) {
    const size = group.reduce((total, entry) => total + JSON.stringify(entry).length, 0);
    const reason = group.some(entry => input.nativeToolCallIds?.has(entry.toolCallId)) ? "native_required"
      : group.some(entry => incompleteView.has(entry.toolCallId))
        ? "partial_without_coverage"
      : group.some(entry => entry.result.length > (input.maxEntryCharacters ?? Infinity)) ? "entry_limit"
      : typeof key === "number" && owners.get(group[0].toolCallId)!.toolCalls.some(call =>
          !materialized.has(call.id) && !input.carried.has(call.id)) ? "atomic_sibling"
      : size > remaining ? "allocation_limit" : undefined;
    if (!reason) { remaining -= size; continue; }
    for (const entry of group) {
      reasons.set(entry.toolCallId, reason);
      materialized.delete(entry.toolCallId);
      nativeFallback.add(entry.toolCallId);
    }
  }
  for (const checkpoint of input.records.checkpoints) {
    if (checkpoint.toolCalls.some(call => input.independentReads?.has(call.id))) continue;
    if (checkpoint.toolCalls.some(call => materialized.has(call.id))
      && checkpoint.toolCalls.some(call => !materialized.has(call.id) && !input.carried.has(call.id))) {
      for (const call of checkpoint.toolCalls) {
        materialized.delete(call.id);
        nativeFallback.add(call.id);
      }
    }
  }
  const selected = [...entries.values()].filter(entry => !retired.has(entry.toolCallId) && materialized.has(entry.toolCallId));
  return { entries: selected, inventory, current, materialized, historical, nativeFallback, reasons };
}

function stripContext(value: unknown): unknown {
  if (!record(value)) return value;
  const { _agentloopContext: _, ...args } = value as Record<string, unknown>;
  return args;
}
function parse(content: string): Record<string, unknown> | undefined {
  try { return record(JSON.parse(content)); } catch { return undefined; }
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
