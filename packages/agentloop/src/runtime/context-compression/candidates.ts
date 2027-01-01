/** Only request-local option identities and cost hints cross the strategy boundary. */
export interface CompressionOption {
  readonly id: string;
  readonly requires: readonly string[];
  readonly conflicts: readonly string[];
  readonly estimatedDeltaTokens: number;
  readonly firstChangedSection?: number;
}
export interface CompressionInput {
  readonly phase: string;
  readonly groups: readonly { readonly id: string; readonly options: readonly CompressionOption[] }[];
  readonly budget: { readonly usableInputTokens: number; readonly targetInputTokens: number; readonly baselineInputTokens: number };
  readonly prefix?: { readonly matchingSections: number; readonly observedCacheReadTokens?: number };
}
export interface CompressionPlan { readonly optionIds: readonly string[] }
export interface ContextCompressionEngine {
  readonly id: string;
  readonly version: string;
  propose(input: CompressionInput, signal: AbortSignal): Promise<readonly CompressionPlan[]>;
}

export const MAX_PLANS = 6;
export const MAX_GROUPS = 64;
export const MAX_OPTIONS = 256;

export function validatePlan(input: CompressionInput, plan: CompressionPlan): string | undefined {
  if (!plan || Object.keys(plan).length !== 1 || !Array.isArray(plan.optionIds)
    || plan.optionIds.length !== input.groups.length) return "shape";
  const ids = new Set(plan.optionIds);
  if (ids.size !== input.groups.length) return "duplicate";
  const choices = new Map<string, CompressionOption>();
  for (const group of input.groups) {
    const matches = group.options.filter(option => ids.has(option.id));
    if (matches.length !== 1) return "unknown_or_wrong_group";
    choices.set(matches[0].id, matches[0]);
  }
  const complete = new Set<string>(), active = new Set<string>();
  function check(id: string): string | undefined {
    if (complete.has(id)) return;
    if (active.has(id)) return "cycle";
    const option = choices.get(id);
    if (!option) return "dependency";
    if (option.conflicts.some(other => ids.has(other))) return "conflict";
    active.add(id);
    for (const dependency of option.requires) {
      const error = check(dependency);
      if (error) return error;
    }
    active.delete(id);
    complete.add(id);
  }
  for (const id of ids) {
    const error = check(id);
    if (error) return error;
  }
}
