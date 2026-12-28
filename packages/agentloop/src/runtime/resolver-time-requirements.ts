import { RESOLVER_TIME_REQUIREMENTS_SCHEMA } from "./resolver-time-schema.ts";
export { RESOLVER_TIME_REQUIREMENTS_SCHEMA } from "./resolver-time-schema.ts";
import { planDiagnostic, planDiagnosticAt, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import { compileResolverTemporalScope, TemporalScopeFieldError,
  type TemporalRole, type RuntimeClock, type ResolvedTemporalScope, type PendingTemporalRequirement, type RecurringTimeCondition } from "./runtime-clock.ts";

interface TimeRequirement {
  readonly kind: "interval" | "recurring" | "business_calendar"; readonly expression: string;
  readonly role?: string; readonly targetIds?: readonly string[]; readonly scope?: ResolvedTemporalScope;
}

export function parseResolverTimeRequirements(value: unknown, clock: RuntimeClock, targets?: readonly string[], calendarLookup = false, fixedPeriods?: readonly string[]): {
  readonly requirements: readonly TimeRequirement[]; readonly diagnostics: readonly PlanDiagnostic[];
} {
  if (value === undefined) return { requirements: [], diagnostics: [] };
  if (!Array.isArray(value) || value.length > 8) return { requirements: [], diagnostics: [
    planDiagnostic("timeRequirements", value, "at most eight selected time conditions; use [] or omit when no condition applies"),
  ] };
  const requirements: TimeRequirement[] = [], diagnostics: PlanDiagnostic[] = [], seen = new Set<string>();
  for (const [index, item] of value.entries()) {
    const row = item !== null && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : undefined;
    const identities = [row?.role, row?.expression, row?.outputIndexes, row?.kind === "recurring"];
    const identity = JSON.stringify(identities);
    const valid = row && Object.keys(row).every(key => (Object.hasOwn(RESOLVER_TIME_REQUIREMENTS_SCHEMA.items.properties, key) || key === "targetIds"))
      && (row.role === undefined || typeof row.role === "string" && row.role.trim().length > 0 && row.role.length <= 240)
      && (row.kind === "interval" || row.kind === "recurring" || calendarLookup && row.kind === "business_calendar")
      && typeof row.expression === "string" && row.expression.length > 0 && row.expression.length <= 240
      && row.expression.trim() === row.expression && !seen.has(identity);
    const reject = (expected: string) => diagnostics.push({
      ...planDiagnosticAt(["timeRequirements", index], item, expected), removable: true,
    });
    if (!valid) {
      reject("Remove a non-condition or optional date. Ask for a required user choice through clarification. Choose only an offered kind with a nonempty expression and valid targets.");
      continue;
    }
    // Model input selects output positions only. Formal target identities are
    // owned by Runtime and are never requested from the model.
    if (Object.hasOwn(row, "targetIds")) {
      diagnostics.push({ ...planDiagnosticAt(["timeRequirements", index, "targetIds"], row.targetIds,
        "Remove this retired identity field. Omit outputIndexes for the whole task; select output positions only for a genuine subset."),
        code: "UNKNOWN_TIME_FIELD", removable: true });
      continue;
    }
    const outputIndexes = row.outputIndexes;
    if (outputIndexes !== undefined && (!Array.isArray(outputIndexes) || !outputIndexes.length || outputIndexes.length > 8
      || new Set(outputIndexes).size !== outputIndexes.length
      || outputIndexes.some(i => !Number.isInteger(i) || i < 0 || !targets || i >= targets.length))) {
      diagnostics.push({ ...planDiagnosticAt(["timeRequirements", index, "outputIndexes"], outputIndexes,
        "Select distinct zero-based positions of current outputs, or omit outputIndexes for the whole task."),
        removable: true });
      continue;
    }
    const { kind, role, expression, outputIndexes: _, ...spec } = row as {
      kind: TimeRequirement["kind"]; expression: string; role?: string; outputIndexes?: readonly number[];
    } & Record<string, unknown>;
    const targetIds = Array.isArray(outputIndexes) ? outputIndexes.map(i => targets![i]!) : undefined;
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
      if (typeof period === "string" && fixedPeriods && !fixedPeriods.includes(period)) {
        reject("The fixed period is not present in user authority. Select the requested relative window without calculating a fixed date.");
        continue;
      }
      try { scope = compileResolverTemporalScope({ expression, ...spec }, clock); }
      catch (error) {
        if (!(error instanceof TemporalScopeFieldError)) throw error;
        reject(error.message);
        continue;
      }
    } else if (Object.keys(spec).length) {
      reject("Omit interval fields for a recurrence or business calendar.");
      continue;
    }
    if (kind === "business_calendar" && (role || requirements.some(item => !item.role && item.kind !== "recurring"))
      || kind === "interval" && !role && requirements.some(item => item.kind === "business_calendar")) {
      reject("A business calendar lookup must be the sole global interval. Clarify any unresolved user choice first.");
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
    pendingTemporalRequirements: interval?.kind === "business_calendar" ? [{ expression: interval.expression, ...targets(interval) }] : [] };
}
