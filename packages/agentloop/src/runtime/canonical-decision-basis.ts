import { acceptedCanonicalDelivery, canonicalRunStateRef, type CanonicalRunState } from "./canonical-run-state.ts";
import { currentCanonicalContext } from "./current-canonical-context.ts";

/** Model view only. Admission, Assessment and committers keep the full authority. */
export function projectCanonicalDecisionBasis(state: CanonicalRunState) {
  const acceptedOwners = new Set(Object.values(state.targets).flatMap(target => acceptedCanonicalDelivery(target) === undefined ? [] : target.ownerStepIds));
  const current = currentCanonicalContext(state);
  // Assessment/recovery own this narrower selection; planning retains every
  // non-retired Step. Shared currentness rules do not unify stage relevance.
  const steps = Object.fromEntries(Object.entries(current.steps).filter(([id, step]) => step.status !== "satisfied" || acceptedOwners.has(id)));
  const { gaps, targets } = current;
  return { ...state, steps, gaps, targets,
    history: { canonicalState: canonicalRunStateRef(state), historicalStepCount: Object.keys(state.steps).length - Object.keys(steps).length,
      resolvedGapCount: state.gaps.length - gaps.length,
      instruction: "This is a projection of the identified canonical revision. Closed gaps, retired steps and superseded claims remain persisted; their absence here is not evidence that an operation never occurred. Exact user amendments are retained. Open gaps can close only through canonical transitions, never through model context items." },
  };
}
