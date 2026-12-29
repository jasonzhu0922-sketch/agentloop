import { RESOLVER_TIME_REQUIREMENTS_SCHEMA } from "./resolver-time-schema.ts";
export { RESOLVER_TIME_REQUIREMENTS_SCHEMA } from "./resolver-time-schema.ts";
import { planDiagnostic, planDiagnosticAt, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import { compileResolverTemporalScope, TemporalScopeFieldError,
  type TemporalRole, type RuntimeClock, type ResolvedTemporalScope, type PendingTemporalRequirement, type RecurringTimeCondition } from "./runtime-clock.ts";

interface TimeRequirement {
  readonly kind: "interval" | "recurring" | "business_calendar"; readonly expression: string;
  readonly role?: string; readonly targetIds?: readonly string[]; readonly scope?: ResolvedTemporalScope;
}

/** Hard limits never invite the model to weaken a valid decision. */
export function resolverCapacity(path: string, value: unknown, expected: string): PlanDiagnostic {
  return { ...planDiagnostic(path, value, expected, []), code: "RUNTIME_CAPACITY", stage: "compile" };
}

export function parseResolverTimeRequirements(value: unknown, clock: RuntimeClock, targets: readonly string[] | null = [], calendarLookup = false, fixedPeriods?: readonly string[]): {
  readonly requirements: readonly TimeRequirement[]; readonly diagnostics: readonly PlanDiagnostic[];
} {
  if (value === undefined) return { requirements: [], diagnostics: [] };
  if (Array.isArray(value) && value.length > RESOLVER_TIME_REQUIREMENTS_SCHEMA.maxItems)
    return { requirements: [], diagnostics: [resolverCapacity("timeRequirements", value, "Runtime supports at most eight time conditions.")] };
  if (!Array.isArray(value)) return { requirements: [], diagnostics: [
    planDiagnostic("timeRequirements", value, "at most eight selected time conditions; use [] or omit when no condition applies"),
  ] };
  const requirements: TimeRequirement[] = [], diagnostics: PlanDiagnostic[] = [], seen = new Set<string>();
  for (const [index, item] of value.entries()) {
    const row = item !== null && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : undefined;
    const identities = [row?.role, row?.expression, row?.outputIndexes, row?.kind === "recurring"];
    const identity = JSON.stringify(identities);
    const valid = row && (row.role === undefined || typeof row.role === "string" && row.role.trim().length > 0 && row.role.length <= 240)
      && (row.kind === "interval" || row.kind === "recurring" || row.kind === "business_calendar")
      && typeof row.expression === "string" && row.expression.length > 0 && row.expression.length <= 240
      && row.expression.trim() === row.expression && !seen.has(identity);
    const reject = (expected: string, removable = true) => diagnostics.push({
      ...planDiagnosticAt(["timeRequirements", index], item, expected), removable,
    });
    if (!valid) {
      reject("Select an offered condition kind, distinct expression and valid role. Withdraw only a non-condition or duplicate.");
      continue;
    }
    const unknown = Object.keys(row).filter(key => !Object.hasOwn(RESOLVER_TIME_REQUIREMENTS_SCHEMA.items.properties, key));
    if (unknown.length) {
      for (const key of unknown) diagnostics.push({ ...planDiagnosticAt(["timeRequirements", index, key], row[key],
        key === "targetIds" ? "Remove this retired identity field. Runtime binds the targets from outputIndexes."
          : "Remove the unknown time field and preserve this condition."), code: "UNKNOWN_TIME_FIELD", removable: true });
      continue;
    }
    if (row.kind === "business_calendar" && !calendarLookup) {
      diagnostics.push({ ...planDiagnosticAt(["timeRequirements", index, "kind"], row.kind,
        "No authorized business calendar lookup is available for this condition."), allowedPaths: [],
        code: "CAPABILITY_UNAVAILABLE", stage: "admission" });
      continue;
    }
    const outputIndexes = row.outputIndexes;
    if (outputIndexes !== undefined && (!Array.isArray(outputIndexes) || !outputIndexes.length || outputIndexes.length > 8
      || new Set(outputIndexes).size !== outputIndexes.length
      || outputIndexes.some(i => !Number.isInteger(i) || i < 0 || i >= 8 || targets !== null && i >= targets.length))) {
      diagnostics.push({ ...planDiagnosticAt(["timeRequirements", index, "outputIndexes"], outputIndexes,
        "Select distinct zero-based positions of current outputs, or omit outputIndexes for the whole task."),
        removable: true });
      continue;
    }
    const { kind, role, expression, outputIndexes: _, ...spec } = row as {
      kind: TimeRequirement["kind"]; expression: string; role?: string; outputIndexes?: readonly number[];
    } & Record<string, unknown>;
    const targetIds = Array.isArray(outputIndexes) && targets ? outputIndexes.map(i => targets[i]!) : undefined;
    let scope: ResolvedTemporalScope | undefined;
    if (kind === "interval") {
      const { window, period, startInclusive, endExclusive, timeZone } = spec;
      // An empty proposal carries no interpretation yet. The Resolver can
      // still withdraw a spurious non-condition or supply its missing form.
      if (period === undefined && startInclusive === undefined && endExclusive === undefined
        && window && typeof window === "object" && !Array.isArray(window) && !Object.keys(window).length) {
        reject("No window was selected. Supply the required condition or withdraw a non-condition.");
        continue;
      }
      if (timeZone !== undefined && (typeof timeZone !== "string" || !timeZone)) {
        diagnostics.push(planDiagnosticAt(["timeRequirements", index, "timeZone"], timeZone, "Supply a valid IANA time zone."));
        continue;
      }
      const forms = Number(window !== undefined) + Number(period !== undefined) + Number(startInclusive !== undefined || endExclusive !== undefined);
      if (forms !== 1 || period !== undefined && (typeof period !== "string" || !period.length || period.length > 40)
        || (startInclusive !== undefined || endExclusive !== undefined) && (typeof startInclusive !== "string" || typeof endExclusive !== "string")) {
        reject("For interval, supply exactly one of window, a complete fixed civil period, or both RFC3339 bounds. Use an optional IANA time zone.", forms === 0);
        continue;
      }
      if (fixedPeriods?.length === 0 && startInclusive !== undefined) {
        reject("No fixed civil date was supplied. Preserve the requested condition and select a relative window without computing dates.", false);
        continue;
      }
      if (typeof period === "string" && fixedPeriods && !fixedPeriods.includes(period)) {
        reject("The fixed period is not present in user authority. Select the requested condition without calculating a fixed date.", false);
        continue;
      }
      try { scope = compileResolverTemporalScope({ expression, ...spec }, clock); }
      catch (error) {
        if (!(error instanceof TemporalScopeFieldError)) throw error;
        for (const issue of error.diagnostics) {
          const prefix = "timeRequirements[" + index + "]";
          diagnostics.push({ ...issue, path: issue.path.replace(/^temporalScope/u, prefix),
            pointer: issue.pointer.replace(/^\/temporalScope/u, "/timeRequirements/" + index),
            allowedPaths: issue.allowedPaths.map(p => p.replace(/^temporalScope/u, prefix)),
            expected: issue.expected === error.message ? issue.expected : error.message + " " + issue.expected });
        }
        continue;
      }
    } else if (Object.keys(spec).length) {
      reject("Omit interval fields for a recurrence or business calendar.");
      continue;
    }
    if (kind === "business_calendar" && (role || requirements.some(item => !item.role && item.kind !== "recurring"))
      || kind === "interval" && !role && requirements.some(item => item.kind === "business_calendar")) {
      diagnostics.push(resolverCapacity("timeRequirements[" + index + "]", item,
        "Runtime can look up only a single global business calendar interval."));
      continue;
    }
    seen.add(identity);
    requirements.push({ kind, expression, ...(role ? { role } : {}), ...(targetIds ? { targetIds } : {}), ...(scope ? { scope } : {}) });
  }
  return { requirements, diagnostics };
}

export const sameTimeTargets = (left?: readonly string[], right?: readonly string[]) =>
  (left?.length ?? 0) === (right?.length ?? 0) && (left ?? []).every(id => right?.includes(id));

export function mergeTemporalRoles(previous: readonly TemporalRole[] = [], changes: readonly TemporalRole[], removed: readonly string[] = []) {
  return [...previous.filter(prior => !removed.some(role => role === prior.role)
    && !changes.some(item => item.role === prior.role && sameTimeTargets(item.targetIds, prior.targetIds))), ...changes];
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
