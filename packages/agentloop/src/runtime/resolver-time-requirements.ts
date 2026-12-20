import { planDiagnostic, planDiagnosticAt, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import { compileResolverTemporalScope, TEMPORAL_WINDOW_SCHEMA, TemporalScopeFieldError, validTimeTargets,
  type TemporalRole, type RuntimeClock, type ResolvedTemporalScope, type PendingTemporalRequirement, type RecurringTimeCondition } from "./runtime-clock.ts";

const intervalFields = {
  window: TEMPORAL_WINDOW_SCHEMA,
  period: { type: "string", minLength: 1, maxLength: 40, description: "One fixed civil unit, for example 2026, 2026-10, 2026-10-15, 2026-Q4 or 2026-H2. Runtime derives both local boundaries." },
  startInclusive: { type: "string", description: "For a fixed range, inclusive RFC3339 timestamp with UTC offset. Supply with endExclusive." },
  endExclusive: { type: "string", description: "For a fixed range, exclusive RFC3339 timestamp with UTC offset. Supply with startInclusive." },
  timeZone: { type: "string", description: "IANA zone selected for this condition. Omit to use the frozen Run time zone." },
} as const;
const requirementFields = {
  kind: { enum: ["interval", "recurring", "pending"], description: "interval for a known period, recurring for a repeating condition, pending only if an authoritative business definition is needed before the interval can be selected." },
  expression: { type: "string", minLength: 1, maxLength: 240, description: "Describe the selected condition. Paraphrasing is allowed. Selecting a dated file does not request filtering its contents." },
  role: { type: "string", minLength: 1, maxLength: 240, description: "Object or event constrained by this period when distinct roles exist. Use one entry per role, even for equal periods." },
  targetIds: { type: "array", minItems: 1, maxItems: 8, uniqueItems: true, items: { type: "string" }, description: "When this condition applies to only some deliverables, select those target IDs." },
} as const;
type IntervalKeys = keyof typeof intervalFields;
const intervalVariant = (...keys: (Exclude<IntervalKeys, "timeZone">)[]) => ({
  type: "object", additionalProperties: false, required: ["kind", "expression", ...keys],
  properties: { kind: { const: "interval" }, expression: {}, role: {}, targetIds: {}, timeZone: {},
    ...Object.fromEntries(keys.map(key => [key, {}])) },
});

/** Model input only. Adopted intervals and pending decisions retain their existing owners. */
export const RESOLVER_TIME_REQUIREMENTS_SCHEMA = {
  type: "array", maxItems: 8,
  description: "Decide the requested time conditions governing work or data. Use one interval form for each known period. Dates to write into an output belong in its content requirements. Omit when no time condition applies or the selected prior observation already supplies it. For follow-ups, submit only new or changed conditions.",
  items: { type: "object", additionalProperties: false, required: ["kind", "expression"],
    properties: { ...requirementFields, ...intervalFields },
    oneOf: [intervalVariant("window"), intervalVariant("period"), intervalVariant("startInclusive", "endExclusive"),
      { type: "object", additionalProperties: false, required: ["kind", "expression"],
        properties: { kind: { enum: ["recurring", "pending"] }, expression: {}, role: {}, targetIds: {} } }],
  },
} as const;

interface TimeRequirement {
  readonly kind: "interval" | "recurring" | "pending"; readonly expression: string;
  readonly role?: string; readonly targetIds?: readonly string[]; readonly scope?: ResolvedTemporalScope;
}

export function parseResolverTimeRequirements(value: unknown, clock: RuntimeClock, targets?: readonly string[]): {
  readonly requirements: readonly TimeRequirement[]; readonly diagnostics: readonly PlanDiagnostic[];
} {
  if (value === undefined) return { requirements: [], diagnostics: [] };
  if (!Array.isArray(value) || value.length > 8) return { requirements: [], diagnostics: [
    planDiagnostic("timeRequirements", value, "at most eight selected time conditions; use [] or omit when no condition applies"),
  ] };
  const requirements: TimeRequirement[] = [], diagnostics: PlanDiagnostic[] = [], seen = new Set<string>();
  for (const [index, item] of value.entries()) {
    const row = item !== null && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : undefined;
    const identities = [row?.role, row?.expression, row?.targetIds, row?.kind === "recurring"];
    const identity = JSON.stringify(identities);
    const valid = row && Object.keys(row).every(key => Object.hasOwn(RESOLVER_TIME_REQUIREMENTS_SCHEMA.items.properties, key))
      && (row.targetIds === undefined || validTimeTargets(row.targetIds) && row.targetIds.every(id => !targets || targets.includes(id)))
      && (row.role === undefined || typeof row.role === "string" && row.role.trim().length > 0 && row.role.length <= 240)
      && (row.kind === "interval" || row.kind === "recurring" || row.kind === "pending")
      && typeof row.expression === "string" && row.expression.length > 0 && row.expression.length <= 240
      && row.expression.trim() === row.expression && !seen.has(identity);
    const reject = (expected: string) => diagnostics.push({
      ...planDiagnosticAt(["timeRequirements", index], item, expected), removable: true,
    });
    if (!valid) {
      reject("Use one time condition with kind=interval|recurring|pending, a nonempty expression up to 240 characters, and valid optional role and target IDs.");
      continue;
    }
    const { kind, role, targetIds, expression, ...spec } = row as {
      kind: TimeRequirement["kind"]; expression: string; role?: string; targetIds?: readonly string[];
    } & Record<string, unknown>;
    let scope: ResolvedTemporalScope | undefined;
    if (kind === "interval") {
      const { window, period, startInclusive, endExclusive, timeZone } = spec;
      const forms = Number(window !== undefined) + Number(period !== undefined) + Number(startInclusive !== undefined || endExclusive !== undefined);
      if (forms !== 1 || period !== undefined && (typeof period !== "string" || !period.length || period.length > 40)
        || (startInclusive !== undefined || endExclusive !== undefined) && (typeof startInclusive !== "string" || typeof endExclusive !== "string")
        || timeZone !== undefined && (typeof timeZone !== "string" || !timeZone)) {
        reject("For interval, supply exactly one of window, a complete fixed civil period, or both RFC3339 bounds. Use an optional IANA time zone.");
        continue;
      }
      try { scope = compileResolverTemporalScope({ expression, ...spec }, clock); }
      catch (error) {
        if (!(error instanceof TemporalScopeFieldError)) throw error;
        reject(error.message);
        continue;
      }
    } else if (Object.keys(spec).length) {
      reject("Recurring and pending conditions take only expression, role and targetIds; omit interval fields.");
      continue;
    }
    seen.add(identity);
    requirements.push({ kind, expression, ...(role ? { role } : {}), ...(targetIds ? { targetIds } : {}), ...(scope ? { scope } : {}) });
  }
  return { requirements, diagnostics };
}

/** Project the compiled decisions onto the existing global and per-role slots. */
export function prepareResolverTimeRequirements(requirements: readonly TimeRequirement[]): {
  readonly temporalScope?: ResolvedTemporalScope; readonly recurringTime?: RecurringTimeCondition;
  readonly pendingTemporalRequirements: readonly PendingTemporalRequirement[]; readonly temporalRoles: readonly TemporalRole[];
} {
  const intervals = requirements.filter(item => !item.role && item.kind !== "recurring");
  const recurrences = requirements.filter(item => !item.role && item.kind === "recurring" && !item.targetIds);
  const interval = intervals.length === 1 ? intervals[0] : undefined;
  const recurrence = recurrences.length === 1 ? recurrences[0] : undefined;
  const targets = (item: TimeRequirement) => item.targetIds ? { targetIds: item.targetIds } : {};
  const temporalRoles = requirements.filter(item => item !== interval && item !== recurrence).map(item => ({
    ...(item.role ? { role: item.role } : {}), expression: item.expression, ...targets(item),
    kind: item.kind === "recurring" ? "recurring" as const : "interval" as const, ...(item.scope ? { scope: item.scope } : {}),
  }));
  return { temporalRoles, ...(interval?.scope ? { temporalScope: { ...interval.scope, ...targets(interval) } } : {}),
    ...(recurrence ? { recurringTime: { kind: "recurring" as const, expression: recurrence.expression } } : {}),
    pendingTemporalRequirements: interval?.kind === "pending" ? [{ expression: interval.expression, ...targets(interval) }] : [] };
}
