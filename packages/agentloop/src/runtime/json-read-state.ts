import { projectJsonQueryNavigation } from "./json-read-continuation.ts";
import { observationHash, successfulObservation } from "./observation-identity.ts";
import type { CommittedDecisionRecords } from "./committed-decision-records.ts";

const record = (value: unknown): Record<string, any> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : undefined;

/** Additive interpretation of v1 fields; complete/sourceComplete keep their
 * original whole-selection meaning, including on the final partial page. */
export function jsonQueryReadState(query: Record<string, any>) {
  const hasValue = Object.hasOwn(query, "value") || Object.hasOwn(query, "values");
  const valuesComplete = query.found !== false && hasValue && query.valueOmitted !== true && query.valuesComplete !== false;
  const offset = query.offset;
  const returned = query.returned;
  const arrayWindow = Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(returned) && returned >= 0;
  return {
    schema: "agentloop.jsonQueryReadState/v1" as const,
    valuesComplete,
    ...(query.selectionKind === undefined ? {} : { windowKind: query.selectionKind }),
    ...(Number.isSafeInteger(query.characterOffset) && typeof query.value === "string"
      ? { characterRange: { start: query.characterOffset, end: query.characterOffset + query.value.length } } : {}),
    ...(arrayWindow && query.selectionKind === "properties" ? { propertyRange: { start: offset as number, end: offset + returned } } : {}),
    ...(arrayWindow && query.selectionKind !== "properties" && Array.isArray(query.value) ? { itemRange: { start: offset as number, end: offset + returned } } : {}),
    hasMore: typeof query.nextCharacterOffset === "number" || typeof query.nextOffset === "number" ? true
      : query.nextCharacterOffset === null || query.nextOffset === null ? false : undefined,
    sourceComplete: typeof query.sourceComplete === "boolean" ? query.sourceComplete : query.complete === true,
  };
}

/** Coverage is disposable, scoped to a verified source version and permission
 * identity. It never authorizes reads or declares business evidence sufficient. */
export function deriveJsonReadCoverage(observations: readonly CommittedDecisionRecords["observations"][number][], currentSources?: readonly { readonly path: string; readonly sha256?: string; readonly presence?: string }[], authorizationScope?: { readonly runId: string; readonly planId: string; readonly stepId: string; readonly planVersion?: number }) {
  const groups = new Map<string, { path: string; sha256: string; sourcePointer: string; sourceVersionStatus: "current" | "superseded" | "missing" | "unrevalidated"; totalItems: number; ranges: { start: number; end: number }[]; toolCallIds: string[]; seen: Map<string, number> }>();
  for (const observation of observations) {
    const identity = successfulObservation({ ...observation, ...observation.executionOutcome });
    if (!identity || observation.isError) continue;
    let body: Record<string, any> | undefined;
    try { body = record(JSON.parse(observation.content)); } catch { continue; }
    if (body?.schema !== "agentloop.jsonRead/v1" || typeof body.path !== "string" || typeof body.sha256 !== "string" || !Array.isArray(body.queries)) continue;
    const dependency = identity.request?.dependencies.length === 1 ? identity.request.dependencies[0] : undefined;
    if (!dependency || dependency.sha256 !== body.sha256) continue;
    const current = currentSources?.find(source => source.path === dependency.path || source.path === body.path);
    const sourceVersionStatus = current?.presence === "missing" || current?.presence === "deleted" ? "missing" as const : current?.sha256 === body.sha256 ? "current" as const : current?.sha256 ? "superseded" as const : "unrevalidated" as const;
    const retained = retainedJsonQueryValues(body.queries);
    for (const [index, raw] of body.queries.entries()) {
      const query = record(raw);
      if (!query) continue;
      const state = jsonQueryReadState({ ...query, valueOmitted: query.valueOmitted === true || !retained.has(index) });
      if (!state.valuesComplete || !state.itemRange || !Number.isSafeInteger(query.totalItems) || query.totalItems < state.itemRange.end
        || !Array.isArray(query.value) || query.value.length !== query.returned) continue;
      const sourcePointer = query.sourcePointer ?? query.pointer;
      if (typeof sourcePointer !== "string") continue;
      const key = observationHash([identity.request!.sourceScope, body.path, body.sha256, sourcePointer, query.totalItems]);
      const group = groups.get(key) ?? { path: body.path, sha256: body.sha256, sourcePointer, sourceVersionStatus, totalItems: query.totalItems, ranges: [] as { start: number; end: number }[], toolCallIds: [] as string[], seen: new Map<string, number>() };
      const signature = `${identity.signature}:${sourcePointer}`;
      const previous = group.seen.get(signature);
      if (previous === undefined) {
        group.seen.set(signature, group.toolCallIds.length);
        group.ranges.push(state.itemRange); group.toolCallIds.push(observation.toolCallId);
      } else group.toolCallIds[previous] = observation.toolCallId;
      groups.set(key, group);
    }
  }
  return [...groups.values()].map(group => {
    const ranges: { start: number; end: number }[] = [];
    for (const range of group.ranges.sort((a, b) => a.start - b.start)) {
      const last = ranges.at(-1);
      if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
      else ranges.push({ ...range });
    }
    const { seen: _seen, ...coverage } = group;
    return { ...coverage, ...(authorizationScope === undefined ? {} : { authorizationScope }), ranges, sourceCovered: ranges.length === 1 && ranges[0]!.start === 0 && ranges[0]!.end === group.totalItems,
      instruction: "Use the exact retained windows by toolCallIds. This is version-scoped read coverage, not task completion or permission to replay." };
  });
}

/** Same value allocation as the native/historical JSON projection. This view
 * never counts saved-but-omitted values as consumed by the model. */
export function retainedJsonQueryValues(queries: readonly any[], budget = 12_000): ReadonlySet<number> {
  const retained = new Set<number>();
  const candidates = queries.flatMap((query, index) => query && (Object.hasOwn(query, "value") || Object.hasOwn(query, "values"))
    ? [{ index, size: JSON.stringify({ value: query.value, values: query.values }).length }] : []);
  for (const candidate of candidates.sort((a, b) => a.size - b.size || a.index - b.index)) {
    if (candidate.size > budget) continue;
    retained.add(candidate.index); budget -= candidate.size;
  }
  return retained;
}

/** Bounded navigation frontier from the existing committed read ledger. Exact
 * values stay in their Results/exchanges. Selection equality includes the
 * producer's source/authorization scope and pinned bytes, never revisionId.
 * A missing selector is a negative file observation, not business evidence. */
export function deriveJsonReadSelections(
  observations: readonly CommittedDecisionRecords["observations"][number][],
  currentSources?: readonly { readonly path: string; readonly sha256?: string; readonly presence?: string }[],
  authorizationScope?: { readonly runId: string; readonly planId: string; readonly stepId: string; readonly planVersion?: number },
) {
  const selections = new Map<string, any>();
  const latestVersions = new Map<string, string>();
  for (const observation of observations) {
    const identity = successfulObservation({ ...observation, ...observation.executionOutcome });
    if (!identity) continue;
    let body: Record<string, any> | undefined;
    try { body = record(JSON.parse(observation.content)); } catch { continue; }
    if (body?.schema !== "agentloop.jsonRead/v1" || !Array.isArray(body.queries) || typeof body.path !== "string") continue;
    const dependency = identity.request?.dependencies.length === 1 ? identity.request.dependencies[0] : undefined;
    if (!dependency || dependency.sha256 !== body.sha256) continue;
    const scopeKey = observationHash([identity.request!.sourceScope, dependency.path]);
    latestVersions.set(scopeKey, body.sha256);
    const retained = retainedJsonQueryValues(body.queries);
    for (const [index, raw] of body.queries.entries()) {
      const query = record(raw);
      if (!query || typeof (query.sourcePointer ?? query.pointer) !== "string") continue;
      const pointer = query.sourcePointer ?? query.pointer;
      const request = record(identity.request!.arguments);
      const rawSelector = Array.isArray(request?.queries) ? request.queries[index] : undefined;
      // Older hosts may not expose the parsed selector; receipt ranges still
      // distinguish array, property and character windows without guessing.
      const selector = rawSelector ?? { pointer, selectionKind: query.selectionKind,
        offset: query.offset, limit: query.limit, characterOffset: query.characterOffset };
      const key = observationHash([scopeKey, body.sha256, selector]);
      const old = selections.get(key);
      const omitted = query.valueOmitted === true || (Object.hasOwn(query, "value") || Object.hasOwn(query, "values")) && !retained.has(index);
      const navigation = projectJsonQueryNavigation(body, query, omitted);
      const state = jsonQueryReadState({ ...query, valueOmitted: omitted });
      const status = query.found === false ? "absent_in_version" : omitted ? "values_omitted"
        : state.valuesComplete ? state.sourceComplete ? "selection_available" : "window_available" : "unavailable";
      const fingerprint = observationHash({ selector, found: query.found, state, value: omitted ? undefined : query.value });
      selections.delete(key);
      selections.set(key, { path: body.path, sha256: body.sha256, sourcePointer: pointer, selector,
        sourceScope: identity.request!.sourceScope, ...(authorizationScope ? { authorizationScope } : {}),
        status, found: query.found, complete: !omitted && query.complete === true, ...state, totalItems: query.totalItems,
        toolCallId: observation.toolCallId, resultRef: observation.resultRef, resultPointer: query.resultPointer,
        nextRead: navigation.nextRead ?? null,
        repeatedWithoutNewContent: old?.fingerprint === fingerprint ? old.repeatedWithoutNewContent + 1 : 0,
        previousToolCallId: old?.fingerprint === fingerprint ? old.toolCallId : undefined,
        ...(old?.fingerprint === fingerprint ? { noProgressReason: query.found === false ? "same_authorized_source_version_and_missing_selector"
          : omitted ? "same_selection_still_omitted_use_continuation" : "same_exact_window_already_available" } : {}),
        fingerprint, scopeKey });
    }
  }
  const all = [...selections.values()];
  // Keep the most recent still-applicable continuation even when a later
  // missing-selector batch fills the bounded frontier. Do not pin every read.
  const useful = [...all].reverse().find(selection => selection.nextRead
    && selection.sha256 === latestVersions.get(selection.scopeKey)
    && !currentSources?.some(source => source.path === selection.path && (source.presence === "deleted" || source.presence === "missing"
      || source.sha256 !== undefined && source.sha256 !== selection.sha256)));
  const recent = all.slice(-32);
  if (useful && !recent.includes(useful)) { recent.shift(); recent.unshift(useful); }
  const scopes = [...new Map(recent.map(selection => [observationHash(selection.sourceScope).slice(0, 16), selection.sourceScope])).entries()]
    .map(([id, sourceScope]) => ({ id, sourceScope }));
  const sources = [...new Map(recent.map(selection => [observationHash([selection.scopeKey, selection.sha256]).slice(0, 16),
    { path: selection.path, sha256: selection.sha256, scopeId: observationHash(selection.sourceScope).slice(0, 16) }])).entries()]
    .map(([id, source]) => ({ id, ...source }));
  return { schema: "agentloop.jsonReadFrontier/v1" as const, scopes, sources,
    ...(authorizationScope ? { authorizationScope } : {}),
    selections: recent.map(({ fingerprint: _fingerprint, scopeKey, sourceScope, authorizationScope: _authorizationScope, selector: _selector, schema: _schema, ...selection }) => {
      const current = currentSources?.find(source => source.path === selection.path);
      const version = current?.sha256 ?? latestVersions.get(scopeKey);
      const sourceVersionStatus = current?.presence === "missing" || current?.presence === "deleted" ? "missing"
        : version !== selection.sha256 ? "superseded" : current?.sha256 ? "current" : "unrevalidated";
      const { path: _path, sha256: _sha256, ...state } = selection;
      return { ...state, sourceId: observationHash([scopeKey, selection.sha256]).slice(0, 16), sourceVersionStatus };
    }),
    historicalSelectionCount: Math.max(0, all.length - 32),
    instruction: "Join sourceId to sources and scopeId to scopes; use nextRead verbatim. This bounded frontier describes model-visible windows, not task readiness. Reuse retained values through their exact exchanges/Results. values_omitted requires nextRead or a relevant direct selector; absent_in_version is missing only at this pointer, authorized scope and SHA, never NULL, an empty array, another page or a claim about the external source. Properties, items and characters have separate units. Preserve unresolved task criteria; metadata success and a recovery rationale do not establish them. Superseded/missing observations cannot establish current absence. Revalidate unrevalidated sources before reuse. Repeated selectors add no content: use the last useful nextRead, change the relevant selection/source preparation, or report the remaining gap. Navigation grants no access or effect replay.",
  };
}
