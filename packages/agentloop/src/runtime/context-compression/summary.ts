/** Runtime supplies only complete exchange boundaries and a side-effect-free
 * estimate that includes protected exchanges and the replacement envelope. */
export function selectSummaryBoundary(input: {
  boundaries: readonly number[];
  measure: (index: number) => { retained: number; capacity: number };
  baseInputTokens: number; originalTokens: number; target: number;
  minimum: number; preferred: number; tailBudget: number;
}) {
  const { baseInputTokens, originalTokens, target, minimum, preferred, tailBudget } = input;
  let ordinary: number | undefined;
  let feasible: number | undefined;
  let smallestRetained = Infinity;
  for (const index of input.boundaries) {
    const { retained, capacity } = input.measure(index);
    if (capacity < minimum) continue;
    // On equal retained size keep the earlier boundary. A protected
    // exchange already in the suffix need not also enter the summary.
    if (retained < smallestRetained) {
      smallestRetained = retained;
      feasible = index;
    }
    const tailTokens = retained - baseInputTokens;
    if (capacity < target || tailTokens > tailBudget || tailTokens + target + 256 >= originalTokens) continue;
    ordinary ??= index;
    if (retained + target <= preferred) return index;
  }
  return ordinary ?? feasible;
}
