/** Internal, advisory model for matching a context need to its current carrier.
 * It never grants read authority and never changes residency by itself. */
export type ProjectionPrecision = "exact" | "provenance" | "summary";
export type ProjectionCarrier = "native" | "inline" | "absent";
export type ProjectionAvailability = "available" | "unavailable" | "unknown";

export interface ContextProjectionNeed {
  readonly id: string;
  readonly sourceId: string;
  readonly version: string;
  readonly scope: string;
  readonly precision: ProjectionPrecision;
  readonly kind: ContextProjectionRecovery["kind"] | "selected_context" | "skill_body" | "tool_schema";
  readonly selection?: string;
  /** The owner requires an input whose exact value/version is not yet known.
   * No carrier or reader may turn that declaration into proof of provision. */
  readonly unresolved?: "required_input_unavailable";
}

export interface ContextProjectionProvision {
  readonly sourceId: string;
  readonly version: string;
  readonly scope: string;
  readonly precision: ProjectionPrecision;
  readonly carrier: ProjectionCarrier;
  readonly selection?: string;
  readonly target?: string;
}

export interface ContextProjectionRecovery {
  readonly sourceId: string;
  readonly version: string;
  readonly scope: string;
  readonly selection?: string;
  readonly authorization: ProjectionAvailability;
  readonly availability: ProjectionAvailability;
  readonly retention: ProjectionAvailability;
  readonly kind: "result_body" | "producer_exchange" | "exact_arguments" | "recovery_payload";
}

export interface ContextProjectionDecision {
  readonly needId: string;
  readonly satisfaction: "satisfied" | "read_required" | "unsatisfied";
  readonly carrier: ProjectionCarrier;
  readonly disposition: "retain" | "share" | "externalize";
  readonly reason: string;
}

// A source locator is not a summary of its contents. These two views cannot
// substitute for one another; only an exact representation covers both.
function coversPrecision(actual: ProjectionPrecision, required: ProjectionPrecision): boolean {
  return actual === required || actual === "exact";
}

function sameScope(need: ContextProjectionNeed, item: { sourceId: string; version: string; scope: string }): boolean {
  return need.sourceId === item.sourceId && need.version === item.version && need.scope === item.scope;
}

function coversSelection(need: ContextProjectionNeed, item: { selection?: string }): boolean {
  // An unspecified selection denotes the complete source, never an arbitrary
  // window. A child window cannot satisfy a parent or another window.
  return item.selection === undefined || item.selection === need.selection;
}

function covers(need: ContextProjectionNeed, provision: ContextProjectionProvision): boolean {
  return sameScope(need, provision)
    && coversPrecision(provision.precision, need.precision)
    && coversSelection(need, provision)
    && provision.carrier !== "absent";
}

function recoverable(need: ContextProjectionNeed, recovery: readonly ContextProjectionRecovery[]): boolean {
  return recovery.some(item => sameScope(need, item)
    && item.kind === need.kind
    && coversSelection(need, item)
    && item.authorization === "available" && item.availability === "available" && item.retention === "available");
}

/** Pure validation shared by observation and future lifecycle experiments.
 * Unknown capabilities and summaries never satisfy an exact need. */
export function decideContextProjection(input: {
  readonly needs: readonly ContextProjectionNeed[];
  readonly provisions: readonly ContextProjectionProvision[];
  readonly recovery?: readonly ContextProjectionRecovery[];
  readonly presentedTargets?: ReadonlySet<string>;
}): readonly ContextProjectionDecision[] {
  const key = (item: { sourceId: string; version: string; scope: string }) => JSON.stringify([item.sourceId, item.version, item.scope]);
  const provisions = new Map<string, ContextProjectionProvision[]>();
  for (const item of input.provisions) {
    const id = key(item);
    const group = provisions.get(id);
    if (group) group.push(item); else provisions.set(id, [item]);
  }
  const recovery = new Map<string, ContextProjectionRecovery[]>();
  for (const item of input.recovery ?? []) {
    const id = key(item);
    const group = recovery.get(id);
    if (group) group.push(item); else recovery.set(id, [item]);
  }
  return input.needs.map(need => {
    if (need.unresolved) return { needId: need.id, satisfaction: "unsatisfied", carrier: "absent",
      disposition: "retain", reason: need.unresolved };
    const candidates = provisions.get(key(need)) ?? [];
    const presented = (item: ContextProjectionProvision) => item.target !== undefined && input.presentedTargets?.has(item.target) === true;
    const match = candidates.find(item => covers(need, item) && presented(item));
    if (match !== undefined) {
      return { needId: need.id, satisfaction: "satisfied", carrier: match.carrier,
        disposition: "retain", reason: "current_projection_covers_need" };
    }
    const canRead = recoverable(need, recovery.get(key(need)) ?? []);
    const hasTarget = candidates.some(item => coversSelection(need, item) && presented(item));
    return { needId: need.id, satisfaction: canRead && hasTarget ? "read_required" : "unsatisfied",
      carrier: "absent", disposition: "retain",
      reason: !canRead ? "recovery_capability_unknown_or_unavailable"
        : !hasTarget ? "projection_target_not_present" : "exact_read_is_required" };
  });
}
