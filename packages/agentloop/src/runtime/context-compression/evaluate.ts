import { MAX_GROUPS, MAX_OPTIONS, MAX_PLANS, validatePlan, type CompressionInput, type CompressionPlan, type ContextCompressionEngine } from "./candidates.ts";
import { defaultEngine } from "./default-engine.ts";
import { ModelRequestInvalidated } from "../model-request-guard.ts";

interface Trial<T> {
  readonly value: T;
  readonly tokens: number;
  /** First changed section in the current layout, not a cache hit. */
  readonly firstChangedSection?: number;
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** The baseline and the renderer are Runtime-owned. A trial is never a send,
 * authorization decision, compaction checkpoint or committed observation. */
export async function evaluateCompression<T>(options: {
  input: CompressionInput; baseline: T; render: (selected: ReadonlySet<string>) => Trial<T> | Promise<Trial<T>>;
  engine?: ContextCompressionEngine; signal?: AbortSignal; current?: () => boolean; timeoutMs?: number;
}) {
  const { input, signal, engine = defaultEngine } = options;
  const start = performance.now();
  const cpu = process.cpuUsage(), heap = process.memoryUsage().heapUsed;
  const { baselineInputTokens: original, usableInputTokens: hard, targetInputTokens } = input.budget;
  const target = Math.min(hard, targetInputTokens);
  let best: Trial<T> = { value: options.baseline, tokens: original };
  let evaluated = 1, proposed = 0, exhausted = false;
  const rejected: Record<string, number> = {};
  const reject = (reason: string) => { rejected[reason] = (rejected[reason] ?? 0) + 1; };
  const check = () => {
    signal?.throwIfAborted();
    if (options.current && !options.current()) throw new ModelRequestInvalidated("Compression input changed before selection");
  };
  check();
  const groups = input.groups;
  const count = groups.reduce((n,g) => n + g.options.length, 0);
  if (groups.length > MAX_GROUPS || count > MAX_OPTIONS) {
    exhausted = true;
    reject("option_limit");
  } else if (groups.length) {
    const all = groups.flatMap(group => group.options);
    if (new Set(groups.map(group => group.id)).size !== groups.length
      || new Set(all.map(o => o.id)).size !== count || groups.some(g => !g.options.length)
      || validatePlan(input, { optionIds: groups.map(g => g.options[0].id) })) throw new TypeError("Invalid conservative compression options");
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const timeout = options.timeoutMs ?? 75;
    const timer = setTimeout(() => controller.abort(), timeout);
    const stopped = new Promise<never>((_, fail) => combined.addEventListener("abort", () => fail(combined.reason), {once:true}));
    let plans: readonly CompressionPlan[] = [];
    try {
      const response = await Promise.race([engine.propose(freeze(structuredClone(input)), combined), stopped]);
      if (performance.now() - start > timeout) controller.abort();
      combined.throwIfAborted();
      if (!Array.isArray(response)) throw new TypeError();
      proposed = response.length;
      if (proposed > MAX_PLANS) { exhausted = true; reject("plan_limit"); }
      else plans = response;
    } catch {
      exhausted = true;
      reject(controller.signal.aborted ? "timeout" : "engine_error");
    } finally {
      clearTimeout(timer);
    }
    check();
    const seen = new Set([JSON.stringify(groups.map(g => g.options[0].id).sort())]);
    for (const plan of plans) {
      check();
      try {
        const error = validatePlan(input, plan);
        if (error) { reject(error); continue; }
        const key = JSON.stringify([...plan.optionIds].sort());
        if (seen.has(key)) continue;
        seen.add(key);
        const trial = await options.render(new Set(plan.optionIds));
        evaluated++;
        if (!Number.isSafeInteger(trial.tokens) || trial.tokens < 1) { reject("invalid_estimate"); continue; }
        if (trial.tokens >= original) { reject("no_gain"); continue; }
        // When all options overflow keep the smallest for the existing
        // capacity/summary path. It is never admitted to the provider here.
        const prefix = input.prefix?.matchingSections ?? 0;
        const loss = (v: Trial<T>) => Math.max(0, prefix - (v.firstChangedSection ?? prefix));
        const comfortable = trial.tokens <= target && best.tokens <= target;
        if (comfortable && loss(trial) !== loss(best)) {
          if (loss(trial) < loss(best)) best = trial;
          else reject("preserve_prefix");
        } else if (trial.tokens < best.tokens) best = trial;
      } catch { reject("invalid_trial"); }
    }
  }
  check();
  const used = process.cpuUsage(cpu);
  return { ...best, diagnostics: {
    engine: engine.id.slice(0,64), version: engine.version.slice(0,32), groups: groups.length, options: count,
    proposed, evaluated, rejected, exhausted, baselineInputTokens: original, selectedInputTokens: best.tokens,
    firstChangedSection: best.firstChangedSection, targetInputTokens: target, usableInputTokens: hard,
    capacity: best.tokens > hard ? (exhausted ? "search_exhausted" : "requires_capacity_action")
      : best.tokens > target ? "headroom_at_risk" : "within_target",
    cpuMicros: used.user + used.system, elapsedMs: performance.now() - start, heapDeltaBytes: process.memoryUsage().heapUsed - heap,
  } };
}
