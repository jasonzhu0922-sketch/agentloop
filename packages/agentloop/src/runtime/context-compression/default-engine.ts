import { MAX_PLANS, validatePlan, type ContextCompressionEngine, type CompressionPlan } from "./candidates.ts";

export const identityEngine: ContextCompressionEngine = {
  id: "identity", version: "1",
  async propose({ groups }) { return [{ optionIds: groups.map(group => group.options[0].id) }]; },
};

/** Greedy, bounded alternatives. Never enumerate the product of groups. */
export const defaultEngine: ContextCompressionEngine = {
  id: "builtin", version: "1",
  async propose(input, signal) {
    const { groups, prefix } = input;
    const options = groups.flatMap((group, i) => group.options.map(option => ({ option, i })));
    const lookup = new Map(options.map(item => [item.option.id, item]));
    const ranked = options.filter(({ option }) => option.estimatedDeltaTokens < 0)
      .sort((a,b) => a.option.estimatedDeltaTokens - b.option.estimatedDeltaTokens);
    const plans: CompressionPlan[] = [];
    const seen = new Set<string>();
    function propose(start: number, single = false) {
      let ids = groups.map(group => group.options[0].id);
      for (const {option} of ranked) {
        signal.throwIfAborted();
        if ((option.firstChangedSection ?? 0) < start) continue;
        const next = ids.slice();
        const bound = new Set<number>();
        function bind(id: string): boolean {
          const item = lookup.get(id);
          if (!item) return false;
          const { i, option } = item;
          if (bound.has(i)) return next[i] === id;
          if (next[i] !== groups[i].options[0].id && next[i] !== id) return false;
          bound.add(i);
          next[i] = id;
          return option.requires.every(bind);
        }
        if (!bind(option.id) || validatePlan(input, { optionIds: next })) continue;
        ids = next;
        if (single) break;
      }
      const key = JSON.stringify(ids);
      if (!seen.has(key) && plans.length < MAX_PLANS) plans.push({optionIds: ids});
      seen.add(key);
    }
    if (prefix?.matchingSections) propose(prefix.matchingSections);
    propose(0);
    propose(0, true);
    // Independent roots may have different protocol overhead. Retain a
    // bounded single-root alternative even if the larger gain came first.
    for (const {option,i} of ranked) {
      if (plans.length >= MAX_PLANS) break;
      const optionIds = groups.map((group,j) => j === i ? option.id : group.options[0].id);
      const key = JSON.stringify(optionIds);
      if (!seen.has(key) && !validatePlan(input,{optionIds})) {
        plans.push({optionIds});
        seen.add(key);
      }
    }
    return plans;
  },
};
