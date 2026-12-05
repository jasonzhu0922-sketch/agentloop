import { observationHash, successfulObservation } from "./observation-identity.ts";
import type { CommittedDecisionRecords } from "./committed-decision-records.ts";

const record = (value: unknown): Record<string, any> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : undefined;

/** Additive interpretation of v1 fields; complete/sourceComplete keep their
 * original whole-selection meaning, including on the final partial page. */
export function jsonQueryReadState(query: Record<string, any>) {
  const hasValue = Object.hasOwn(query, "value") || Object.hasOwn(query, "values");
  const valuesComplete = query.found !== false && hasValue && query.valueOmitted !== true;
  const offset = query.offset;
  const returned = query.returned;
  const arrayWindow = Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(returned) && returned >= 0;
  return {
    schema: "agentloop.jsonQueryReadState/v1" as const,
    valuesComplete,
    ...(arrayWindow ? { itemRange: { start: offset as number, end: offset + returned } } : {}),
    hasMore: typeof query.nextOffset === "number" ? true : query.nextOffset === null ? false : undefined,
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
    const sourceVersionStatus = current?.presence === "missing" ? "missing" as const : current?.sha256 === body.sha256 ? "current" as const : current?.sha256 ? "superseded" as const : "unrevalidated" as const;
    for (const raw of body.queries) {
      const query = record(raw);
      if (!query) continue;
      const state = jsonQueryReadState(query);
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
