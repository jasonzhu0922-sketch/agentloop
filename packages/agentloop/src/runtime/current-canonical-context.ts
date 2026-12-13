import { acceptedCanonicalDelivery, type CanonicalRunState } from "./canonical-run-state.ts";
import type { CanonicalRunStateRef } from "./canonical-run-state.ts";
import type { ContextProjectionNeed } from "./context-projection.ts";

/** A renderer declares which exact selected representation it actually carries.
 * The canonical owner supplies identity/revision and the real Run/intent scope;
 * the selection never claims that a projection is the entire original state.
 * This is transient provenance, not a grant, a new store or a release receipt. */
export function canonicalContextSource(state: CanonicalRunStateRef, selection: string): ContextProjectionNeed {
  return { id: `canonical:${selection}`, sourceId: state.stateId, version: String(state.revision),
    scope: JSON.stringify({ runId: state.runId, intentId: state.intentId }), selection,
    precision: "exact", kind: "selected_context" };
}

/** Current facts are derived from the canonical owner at each decision boundary.
 * Stage selection remains explicit; this projection neither closes a gap nor
 * retires a Step, grants access, releases history or authorizes publication. */
export function currentCanonicalContext(state: CanonicalRunState) {
  return {
    intent: state.intent,
    targets: Object.fromEntries(Object.entries(state.targets).map(([id, target]) => {
      const accepted = acceptedCanonicalDelivery(target);
      return [id, { ...target, claims: accepted === undefined ? [] : [accepted] }];
    })),
    steps: Object.fromEntries(Object.entries(state.steps).filter(([, step]) => step.status !== "retired")),
    gaps: state.gaps.filter(gap => gap.status === "open"),
  };
}

/** An unresolved failure follows only its formal leaf/repair-scope relationship.
 * A new leaf, a later timestamp or a model claim cannot close or inherit it.
 * Global planning/recovery consume all open gaps through currentCanonicalContext. */
export function currentCanonicalGapsForStep(state: CanonicalRunState, stepId: string) {
  return state.gaps.filter(gap => gap.status === "open" && gap.stepId !== undefined
    && (gap.stepId === stepId || gap.repairScopeStepIds?.includes(stepId)));
}
