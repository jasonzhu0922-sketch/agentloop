import { elapsedScopeOffsetLimit, temporalWindowUnitLimits, TEMPORAL_WINDOW_SCHEMA } from "../shared/temporal-window.ts";
export { TEMPORAL_WINDOW_SCHEMA } from "../shared/temporal-window.ts";
import { appendDynamicPromptSection } from "./prompt-sections.ts";
import type { ModelInvocation } from "./contracts.ts";
import { planDiagnostic, planDiagnosticAt, readPlanDiagnostics, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";

/** Parser-owned locations, not diagnostics inferred from an error message. */
export class TemporalScopeFieldError extends Error {
  readonly diagnostics: readonly PlanDiagnostic[];
  readonly repairBeforePlanning: boolean = false;
  constructor(message: string, diagnostics: readonly PlanDiagnostic[]);
  constructor(message: string, field: string, value: unknown, expected: string);
  constructor(message: string, field: string | readonly PlanDiagnostic[], value?: unknown, expected?: string) {
    super(message);
    this.diagnostics = typeof field === "string"
      ? [planDiagnostic(`temporalScope.${field}`, value, expected!)] : field;
  }
}

/** Known calendar structure can be repaired before planning without new evidence. */
class ImmediateTemporalScopeFieldError extends TemporalScopeFieldError {
  override readonly repairBeforePlanning = true;
}

/** One immutable reference instant per Run, not a moving date per model phase. */
export interface RuntimeClock {
  readonly schema: "agentloop.runtimeClock/v1";
  readonly source: "runtime";
  readonly anchorDateTimeIso: string;
  readonly timeZone: string;
  readonly timeZoneSource: "runtime_configuration" | "runtime_host";
  readonly localDate: string;
}

export function localDateAt(instant: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(instant);
  const part = (name: string) => parts.find((item) => item.type === name)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

const offsetTimestampPattern = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
export function parseOffsetTimestamp(value: unknown): number {
  if (typeof value !== "string" || !offsetTimestampPattern.test(value)) throw new Error("Time bounds require valid RFC3339 timestamps with explicit offsets");
  const date = value.slice(0, 10);
  const civil = Date.parse(`${date}T00:00:00Z`);
  const result = Date.parse(value);
  if (!Number.isFinite(civil) || new Date(civil).toISOString().slice(0, 10) !== date || !Number.isFinite(result)) throw new Error("Invalid calendar timestamp");
  return result;
}

export function createRuntimeClock(now = Date.now(), timeZone?: string): RuntimeClock {
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  return Object.freeze({
    schema: "agentloop.runtimeClock/v1", source: "runtime", anchorDateTimeIso: new Date(now).toISOString(),
    timeZone: zone, timeZoneSource: timeZone === undefined ? "runtime_host" : "runtime_configuration",
    localDate: localDateAt(now, zone),
  });
}

/** Apply at the common model boundary, including resolver, retries and recovery. */
export function withRuntimeClock(invocation: ModelInvocation, clock: RuntimeClock, temporalScope?: ResolvedTemporalScope, recurringTime?: RecurringTimeCondition, pending?: readonly PendingTemporalRequirement[], obligations?: readonly import("../planning/contracts.ts").DeferredDecisionObligation[], roles?: readonly TemporalRole[]): ModelInvocation {
  const localCalendarDate = invocation.phase === "planning" && temporalScope !== undefined ? wholeLocalCalendarDate(temporalScope) : undefined;
  const localCalendarRange = temporalScope === undefined ? undefined : wholeLocalCalendarRange(temporalScope);
  const addition = [
    '<runtime_time_context source="server">', JSON.stringify(clock),
    "This is the authoritative reference for relative time in this Run. Use its localDate and timeZone, not model knowledge, historical transcripts, or source timestamps, for today/now. Keep this reference across phases and midnight. A user-supplied historical or hypothetical reference is a task scope, not a change to the runtime clock. Never promote a model-inferred date into an explicit user constraint. Use received/created/modified timestamps according to the declared tool contract; keyword matches do not establish date coverage or exhaustive counts.",
    "</runtime_time_context>",
    ...(!roles?.length ? [] : ['<time_conditions source="interpretation">', JSON.stringify(roles),
      "Apply each condition to its own role. Check actual fields, filters and returned coverage independently.", "</time_conditions>"]),
    ...(!pending?.length ? [] : ['<pending_temporal_requirements source="interpretation">', JSON.stringify(pending),
      "Obtain the named calendar definition before dependent queries. If unavailable, stop at the missing period so Runtime can request the dates from the user. Never choose a default period.", '</pending_temporal_requirements>']),
    ...(!obligations?.length ? [] : ['<unresolved_decision_obligations source="runtime">', JSON.stringify(obligations),
      "These are unresolved local decisions. Their proposals and diagnostics are evidence of an open issue, not adopted values or permission. Continue only with work that does not depend on them; obtain evidence and resolve the issue before any affected external effect. Preserve the source and diagnostic when handing the issue to an application tool.", '</unresolved_decision_obligations>']),
    ...(temporalScope === undefined ? [] : ['<resolved_temporal_scope source="server" semantics="derived-not-user-quote">', JSON.stringify({ ...temporalScope, ...(localCalendarDate === undefined ? {} : { localCalendarDate }), ...(localCalendarRange === undefined ? {} : { localCalendarRange }) }), "Apply the adopted interpretation to the affected roles and targets. Check actual query filters and returned coverage against the half-open bounds. Report any conflict with user authority or business definitions before relying on those results.", "</resolved_temporal_scope>"]),
    ...(recurringTime === undefined ? [] : ['<recurring_time_condition source="interpretation">', JSON.stringify(recurringTime), "This is a recurring condition, not a continuous date range. Apply the adopted recurring condition alongside any separate date range. Check actual scheduling or filters and returned coverage. Surface any missing business definition that blocks the action.", "</recurring_time_condition>"]),
  ].join("\n");
  const represented = appendDynamicPromptSection(invocation.systemPrompt, invocation.systemPromptSections, "system.runtimeTime", addition);
  return { ...invocation, systemPrompt: represented.content,
    ...(represented.promptSections === undefined ? {} : { systemPromptSections: represented.promptSections }) };
}

export function parseDeferredDecisionObligations(value: unknown): readonly import("../planning/contracts.ts").DeferredDecisionObligation[] | undefined {
  if (!Array.isArray(value) || value.length > 16) return undefined;
  const result: import("../planning/contracts.ts").DeferredDecisionObligation[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const row = item as Record<string, unknown>;
    const diagnostics = readPlanDiagnostics({ planDiagnostics: row.diagnostics });
    let proposalSize = 0;
    try { proposalSize = JSON.stringify(row.proposal)?.length ?? Infinity; } catch { return undefined; }
    if (Object.keys(row).some(key => !["kind", "status", "sourceQuote", "proposal", "diagnostics", "resolutionBoundary"].includes(key))
      || typeof row.kind !== "string" || !row.kind || row.kind.length > 80 || row.status !== "pending"
      || typeof row.sourceQuote !== "string" || !row.sourceQuote || row.sourceQuote.length > 2_000
      || proposalSize > 8_000 || diagnostics === undefined || diagnostics.length === 0
      || typeof row.resolutionBoundary !== "string" || !row.resolutionBoundary || row.resolutionBoundary.length > 80) return undefined;
    result.push({ kind: row.kind, status: "pending", sourceQuote: row.sourceQuote, proposal: row.proposal,
      diagnostics, resolutionBoundary: row.resolutionBoundary });
  }
  return result;
}

/** A user-quoted recurring condition; its business interpretation is not a Runtime clock calculation. */
export interface RecurringTimeCondition {
  readonly kind: "recurring";
  readonly expression: string;
}

export function validTimeTargets(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 8 && new Set(value).size === value.length
    && value.every(id => typeof id === "string" && id.trim() && id.length <= 128);
}

export interface TemporalRole {
  readonly targetIds?: readonly string[];
  readonly role?: string;
  readonly expression: string;
  readonly kind: "interval" | "recurring";
  readonly scope?: ResolvedTemporalScope;
}
export function parseTemporalRoles(value: unknown): readonly TemporalRole[] | undefined {
  if (!Array.isArray(value) || value.length > 8 || !value.every(item => item && (item.role === undefined || typeof item.role === "string"
    && item.role.trim() && item.role.length <= 240) && typeof item.expression === "string" && item.expression.trim()
    && item.expression.length <= 240 && (item.kind === "interval" || item.kind === "recurring")
    && (item.targetIds === undefined || validTimeTargets(item.targetIds))
    && (item.scope === undefined || item.kind === "interval" && parseResolvedTemporalScope(item.scope)))) return undefined;
  return value;
}

export interface PendingTemporalRequirement { readonly expression: string; readonly targetIds?: readonly string[] }

export function parsePendingTemporalRequirements(value: unknown): readonly PendingTemporalRequirement[] | undefined {
  if (!Array.isArray(value) || value.length > 8) return undefined;
  const seen = new Set<string>();
  const result: PendingTemporalRequirement[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some(key => key !== "expression" && key !== "targetIds")) return undefined;
    const { targetIds } = item;
    if (targetIds !== undefined && !validTimeTargets(targetIds)) return undefined;
    const expression = (item as Record<string, unknown>).expression;
    if (typeof expression !== "string" || !expression || expression.trim() !== expression || expression.length > 240 || seen.has(expression)) return undefined;
    seen.add(expression); result.push({ expression, ...(targetIds ? { targetIds } : {}) });
  }
  return result;
}

/** Runtime-owned read-only view. Absence on an old adapter preserves its old contract. */
export interface EffectiveTemporalContext {
  readonly schema: "agentloop.effectiveTemporalContext/v1";
  readonly canonicalStateId: string;
  readonly canonicalRevision: number;
  readonly runtimeClock?: RuntimeClock;
  readonly temporalScope?: ResolvedTemporalScope;
  readonly temporalRoles?: readonly TemporalRole[];
  readonly recurringTime?: RecurringTimeCondition;
  readonly pendingTemporalRequirements: readonly PendingTemporalRequirement[];
  readonly decisionObligations?: readonly import("../planning/contracts.ts").DeferredDecisionObligation[];
}

export function effectiveTemporalContext(state: import("./canonical-run-state.ts").CanonicalRunState): EffectiveTemporalContext {
  const turn = state.intent.turnResolution;
  const snapshot: EffectiveTemporalContext = structuredClone({ schema: "agentloop.effectiveTemporalContext/v1",
    canonicalStateId: state.stateId, canonicalRevision: state.revision,
    ...(state.intent.runtimeClock === undefined ? {} : { runtimeClock: state.intent.runtimeClock }),
    ...(turn?.temporalScope === undefined ? {} : { temporalScope: turn.temporalScope }),
    ...(turn?.temporalRoles?.length ? { temporalRoles: turn.temporalRoles } : {}),
    ...(turn?.recurringTime === undefined ? {} : { recurringTime: turn.recurringTime }),
    pendingTemporalRequirements: turn?.pendingTemporalRequirements ?? [],
    ...(turn?.decisionObligations === undefined ? {} : { decisionObligations: turn.decisionObligations }),
  });
  const freeze = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  };
  freeze(snapshot); return snapshot;
}

export function parseEffectiveTemporalContext(value: unknown): EffectiveTemporalContext | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as EffectiveTemporalContext;
  if (v.schema !== "agentloop.effectiveTemporalContext/v1" || typeof v.canonicalStateId !== "string" || !v.canonicalStateId
    || !Number.isSafeInteger(v.canonicalRevision) || v.canonicalRevision < 1 || !parsePendingTemporalRequirements(v.pendingTemporalRequirements)
    || v.decisionObligations !== undefined && !parseDeferredDecisionObligations(v.decisionObligations)
    || v.temporalScope !== undefined && !parseResolvedTemporalScope(v.temporalScope)
    || v.temporalRoles !== undefined && !parseTemporalRoles(v.temporalRoles)
    || v.recurringTime !== undefined && !parseRecurringTimeCondition(v.recurringTime)) return undefined;
  if (v.runtimeClock !== undefined && (v.runtimeClock.schema !== "agentloop.runtimeClock/v1" || v.runtimeClock.source !== "runtime"
    || !Number.isFinite(Date.parse(v.runtimeClock.anchorDateTimeIso)) || typeof v.runtimeClock.timeZone !== "string")) return undefined;
  return v;
}

export function parseRecurringTimeCondition(value: unknown): RecurringTimeCondition | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "kind" && key !== "expression") || record.kind !== "recurring"
    || typeof record.expression !== "string" || record.expression.trim() !== record.expression || !record.expression || record.expression.length > 240) return undefined;
  return { kind: "recurring", expression: record.expression };
}

export interface ResolvedTemporalScope {
  readonly targetIds?: readonly string[];
  readonly expression: string;
  readonly basis: "runtime_clock" | "user_explicit";
  readonly timeZone: string;
  readonly anchorDateTimeIso?: string;
  readonly alignment?: "calendar_day" | "calendar_month" | "calendar_quarter" | "calendar_year" | "elapsed_seconds" | "rolling_year";
  /** Additive metadata; old saved scopes retain their original interpretation. */
  readonly interpretationVersion?: number;
  /** Initial adoption receipt, stored with the sole canonical interpretation. */
  readonly adoption?: { readonly planId: string; readonly stepId: string; readonly actionId: string; readonly evidenceRefs: readonly string[]; readonly coveredExpressions: readonly string[] };
  readonly provenance?: { readonly authority: "derived_interpretation"; readonly specification: Readonly<Record<string, unknown>> };
  readonly corrections?: readonly { readonly previous: ResolvedTemporalScope; readonly reason: string; readonly evidenceRefs: readonly string[]; readonly rangeChanged: boolean }[];
  readonly startInclusive: string;
  readonly endExclusive: string;
}

/** Display only: use the adopted interval's own zone, including on Result reuse. */
function wholeLocalCalendarRange(scope: ResolvedTemporalScope): { startDateInclusive: string; endDateInclusive: string } | undefined {
  const start = Date.parse(scope.startInclusive), end = Date.parse(scope.endExclusive);
  if (!(start < end)) return undefined;
  const startDateInclusive = localDateAt(start, scope.timeZone);
  const endDateInclusive = localDateAt(end - 1, scope.timeZone);
  if (startDateInclusive === endDateInclusive || localDateAt(start - 1, scope.timeZone) === startDateInclusive || localDateAt(end, scope.timeZone) === endDateInclusive) return undefined;
  return { startDateInclusive, endDateInclusive };
}

function wholeLocalCalendarDate(scope: ResolvedTemporalScope): string | undefined {
  const start = Date.parse(scope.startInclusive), end = Date.parse(scope.endExclusive);
  if (end <= start || end - start > 48 * 3_600_000) return undefined;
  const localDate = localDateAt(start, scope.timeZone);
  if (localDateAt(start - 1, scope.timeZone) !== localDate && localDateAt(end - 1, scope.timeZone) === localDate
    && localDateAt(end, scope.timeZone) !== localDate) return localDate;
  return undefined;
}

export function parseResolvedTemporalScope(value: unknown): ResolvedTemporalScope | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.expression !== "string" || !record.expression || (record.basis !== "runtime_clock" && record.basis !== "user_explicit") || typeof record.timeZone !== "string"
    || typeof record.startInclusive !== "string" || typeof record.endExclusive !== "string" || !Number.isFinite(Date.parse(record.startInclusive)) || !(Date.parse(record.startInclusive) < Date.parse(record.endExclusive))) return undefined;
  try { parseOffsetTimestamp(record.startInclusive); parseOffsetTimestamp(record.endExclusive); localDateAt(Date.parse(record.startInclusive), record.timeZone); } catch { return undefined; }
  if (record.targetIds !== undefined && !validTimeTargets(record.targetIds)) return undefined;
  if (record.interpretationVersion !== undefined && (!Number.isSafeInteger(record.interpretationVersion) || Number(record.interpretationVersion) < 1)) return undefined;
  if (record.corrections !== undefined && !Array.isArray(record.corrections)) return undefined;
  if (record.basis === "runtime_clock" && (typeof record.anchorDateTimeIso !== "string" || !Number.isFinite(Date.parse(record.anchorDateTimeIso)))) return undefined;
  return value as ResolvedTemporalScope;
}

// Convert a civil day boundary in an IANA zone without treating every day as
// 24 hours. Searching UTC instants also handles non-hour offsets and DST.
export function startOfLocalDay(date: string, timeZone: string): number {
  const nominal = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(nominal) || new Date(nominal).toISOString().slice(0, 10) !== date) throw new RangeError("Invalid calendar date");
  let low = nominal - 36 * 3_600_000;
  let high = nominal + 36 * 3_600_000;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (localDateAt(mid, timeZone) < date) low = mid + 1;
    else high = mid;
  }
  if (localDateAt(low, timeZone) !== date) throw new RangeError("Calendar date does not exist in this time zone");
  return low;
}

/** Local calendar anniversaries use the earlier fold and shift a missing
 * wall time forward by its DST gap. The convention is deterministic. */
function localAnniversary(instant: number, date: string, timeZone: string): number {
  const civil = (value: number) => {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(value);
    const part = (name: string) => Number(parts.find(item => item.type === name)!.value);
    return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"), new Date(value).getUTCMilliseconds());
  };
  const referenceCivil = civil(instant);
  const desired = Date.parse(`${date}T00:00:00Z`) + referenceCivil - Date.parse(`${localDateAt(instant, timeZone)}T00:00:00Z`);
  const offsets = new Set([-36, 0, 36].map(hours => { const probe = desired + hours * 3600000; return civil(probe) - probe; }));
  const candidates = [...offsets].map(offset => desired - offset).sort((a, b) => a - b);
  const exact = candidates.find(candidate => civil(candidate) === desired);
  if (exact !== undefined) return exact;
  const shifted = candidates.filter(candidate => civil(candidate) > desired && localDateAt(candidate, timeZone) === date)
    .sort((a, b) => civil(a) - civil(b))[0];
  if (shifted === undefined) throw new RangeError("Calendar anniversary does not exist in this time zone");
  return shifted;
}

/** Complete civil period syntax shared by Resolver compilation and explicit revisions. */
const civilYear = "([0-9０-９]{4}|[〇零一二三四五六七八九]{4})";
const civilNumber = "([0-9０-９]{1,2}|[二三]?十[一二三四五六七八九]?|[一二三四五六七八九])";
const civilPeriodRules = [
  { unit: "date", pattern: /^([0-9０-９]{4})$/u },
  // Separate patterns avoid backreferences in provider schemas and reject mixed separators.
  ...["-", "/", "\\."].map(separator => ({
    unit: "date" as const,
    pattern: new RegExp(`^([0-9０-９]{4})\\s*${separator}\\s*([0-9０-９]{1,2})(?:\\s*${separator}\\s*([0-9０-９]{1,2}))?$`, "u"),
  })),
  { unit: "date", pattern: new RegExp(String.raw`^${civilYear}\s*年(?:\s*(?:全年|${civilNumber}\s*月(?:\s*(?:${civilNumber}\s*[日号]|份(?:\s*(?:全月|整月))?|全月|整月))?))?$`, "u") },
  { unit: "quarter", pattern: new RegExp(String.raw`^${civilYear}\s*(?:年\s*)?(?:第\s*)?([1-4１-４一二三四])\s*季度?$`, "u") },
  { unit: "quarter", pattern: new RegExp(String.raw`^${civilYear}\s*(?:[年-]\s*)?[Qq]\s*([1-4１-４])$`, "u") },
  { unit: "half", pattern: new RegExp(String.raw`^${civilYear}\s*(?:年\s*)?([上下])半年$`, "u") },
  { unit: "half", pattern: new RegExp(String.raw`^${civilYear}\s*(?:[年-]\s*)?[Hh]\s*([12１２])$`, "u") },
] as const;
const civilPeriodPatterns = civilPeriodRules.map(rule => rule.pattern);

function civilInteger(text: string): number {
  const digits = text.normalize("NFKC").replace(/[〇零一二三四五六七八九]/gu,
    char => String("零一二三四五六七八九".indexOf(char === "〇" ? "零" : char)));
  if (!digits.includes("十")) return Number(digits);
  const [tens, ones] = digits.split("十");
  return Number(tens || 1) * 10 + Number(ones || 0);
}

function fixedCivilPeriod(quote: string, zone: string) {
  for (const { unit, pattern } of civilPeriodRules) {
    const match = pattern.exec(quote);
    if (!match) continue;
    const year = String(civilInteger(match[1]!)).padStart(4, "0");
    const position = match[2];
    const day = match[3] === undefined ? undefined : civilInteger(match[3]);
    const index = position === undefined || position === "上" ? 1 : position === "下" ? 2 : civilInteger(position);
    const months = unit === "quarter" ? 3 : unit === "half" ? 6 : position === undefined ? 12 : 1;
    const month = (index - 1) * months + 1;
    const first = `${year}-${String(month).padStart(2, "0")}-${String(day ?? 1).padStart(2, "0")}`;
    // Validate before advancing. Date arithmetic would otherwise roll invalid
    // dates into the following month. Resolve both midnights in the chosen zone.
    const start = startOfLocalDay(first, zone);
    const next = new Date(first + "T00:00:00Z");
    if (day !== undefined) next.setUTCDate(next.getUTCDate() + 1);
    else next.setUTCMonth(next.getUTCMonth() + months);
    const alignment = day !== undefined ? "calendar_day" : months === 1 ? "calendar_month"
      : months === 3 ? "calendar_quarter" : months === 12 ? "calendar_year" : undefined;
    const period = unit === "quarter" ? year + "-Q" + index : unit === "half" ? year + "-H" + index
      : day !== undefined ? first : position === undefined ? year : first.slice(0, 7);
    return { start, end: startOfLocalDay(next.toISOString().slice(0, 10), zone), alignment, period };
  }
  return undefined;
}

/** Candidate values come from explicit civil literals in user authority, not
 * from a model calculation against the Run clock. Prefer complete literals to
 * overlapping year/month fragments. This recognizes syntax, not task meaning. */
export function resolverFixedPeriodChoices(userTexts: readonly string[]): readonly string[] {
  const periods = new Set<string>();
  for (const text of userTexts) {
    const matches = civilPeriodRules.flatMap(({ pattern }) => [...text.matchAll(new RegExp(pattern.source.slice(1, -1), "gu"))]
      .filter(match => !/[0-9０-９]/u.test(text[match.index! - 1] ?? "")
        && !/[0-9０-９]/u.test(text[match.index! + match[0].length] ?? ""))
      .map(match => ({ text: match[0], start: match.index!, end: match.index! + match[0].length })))
      .sort((a, b) => b.text.length - a.text.length || a.start - b.start);
    const accepted: { start: number; end: number }[] = [];
    for (const match of matches) {
      if (accepted.some(prior => prior.start < match.end && match.start < prior.end)) continue;
      accepted.push(match);
      try {
        const period = fixedCivilPeriod(match.text, "UTC")?.period;
        if (period) periods.add(period);
      } catch { /* Invalid civil literals are not selectable fixed periods. */ }
    }
  }
  return [...periods];
}

const relativeOffsetFields = ["startPeriodOffset", "endPeriodOffset", "startMonthOffset", "endMonthOffset", "startDayOffset", "endDayOffset", "startSecondOffset", "endSecondOffset", "endAtReferenceInstant"] as const;

const calendarScopeFamilies = [
  { alignments: ["calendar_day"], start: "startDayOffset", end: "endDayOffset", limit: 366000 },
  { alignments: ["calendar_month"], start: "startMonthOffset", end: "endMonthOffset", limit: 12000 },
  { alignments: ["calendar_year", "calendar_quarter"], start: "startPeriodOffset", end: "endPeriodOffset", limit: 1000 },
] as const;
function validateCalendarOffsetPair(spec: Record<string, unknown>) {
  const family = calendarScopeFamilies.find(f => (f.alignments as readonly string[]).includes(String(spec.alignment ?? "calendar_day")))!;
  validateOffsetPair(spec, family.start, family.end, family.limit,
    spec.periodShape === "single" ? "single" : spec.endAtReferenceInstant === true ? "through_now" : "range");
}

/** Report both members of a required offset range to the same versioned correction. */
function validateOffsetPair(spec: Record<string, unknown>, startKey: string, endKey: string, limit: number,
  mode: "range" | "single" | "through_now") {
  const keys = mode === "range" ? [startKey, endKey] : [startKey];
  const diagnostics: PlanDiagnostic[] = [];
  for (const key of keys) {
    const maximum = mode === "single" ? limit - 1 : limit;
    const value = spec[key];
    if (!Number.isSafeInteger(value) || Number(value) < -limit || Number(value) > maximum) {
      diagnostics.push(planDiagnostic(`temporalScope.${key}`, value, `an integer from ${-limit} to ${maximum} for the quoted interval; ${((TEMPORAL_SCOPE_SPEC_SCHEMA.properties as Record<string, { description?: string }>)[key]?.description ?? "preserve the selected unit")}`));
    }
  }
  // An unspecified unit with no offsets may denote a recurring condition instead.
  // Preserve the resolver's full intent-repair path until the range shape is known.
  if (spec.alignment === undefined && spec[startKey] === undefined && spec[endKey] === undefined) {
    throw new Error("A continuous relative range needs a unit or offsets");
  }
  if (diagnostics.length) throw new TemporalScopeFieldError("Supply the diagnosed calendar or elapsed offsets together.", diagnostics);
}

// Runtime-only operands. Model choices are compiled once; offsets are never
// another model decision or a second persisted time contract.
type TemporalWindow = { kind: "rolling" | "calendar"; unit: keyof typeof temporalWindowUnitLimits; count: number; end: "instant" | "day_start" | "day_end" | "period_end"; offset?: number; direction?: "past" | "future" };

export function readTemporalWindow(value: unknown): TemporalWindow {
  const invalid = () => new TemporalScopeFieldError("Select one complete semantic time window.", [
    planDiagnostic("temporalScope.window", value, "calendar: unit and past/future relation, optional user count/includeCurrent; current relation requires through=now|period_end. duration: unit and past/future direction, optional user count/anchor. Runtime computes offsets; offset/end and rolling inputs are retired.")]);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const w = value as Record<string, unknown>;
  const count = w.count === undefined ? 1 : w.count;
  if (typeof w.unit !== "string" || !Object.hasOwn(temporalWindowUnitLimits, w.unit)
    || !Number.isSafeInteger(count) || Number(count) < 1 || Number(count) > (temporalWindowUnitLimits as Record<string, number>)[w.unit]!) throw invalid();
  const unit = w.unit as TemporalWindow["unit"];
  if (w.kind === "calendar") {
    if (!["day", "month", "quarter", "year"].includes(unit)) throw invalid();
    if (w.relation === "current") {
      if (Object.keys(w).some(key => !["kind", "unit", "relation", "through"].includes(key))
        || !["now", "period_end"].includes(String(w.through))) throw invalid();
      return { kind: "calendar", unit, count: 1, offset: 0, end: w.through === "now" ? "instant" : "period_end" };
    }
    if (Object.keys(w).some(key => !["kind", "unit", "relation", "count", "includeCurrent"].includes(key))
      || w.relation !== "past" && w.relation !== "future"
      || w.includeCurrent !== undefined && typeof w.includeCurrent !== "boolean") throw invalid();
    const offset = w.relation === "future" ? Number(count) - (w.includeCurrent === true ? 1 : 0)
      : w.includeCurrent === true ? 0 : -1;
    return { kind: "calendar", unit, count: Number(count), offset, end: "period_end" };
  }
  if (w.kind === "duration") {
    if (Object.keys(w).some(key => !["kind", "unit", "direction", "count", "anchor"].includes(key))
      || w.direction !== "past" && w.direction !== "future"
      || w.anchor !== undefined && !["now", "today_start", "today_end"].includes(String(w.anchor))
      || w.anchor === "today_end" && ["second", "minute", "hour"].includes(unit)) throw invalid();
    return { kind: "rolling", unit, count: Number(count), direction: w.direction,
      end: w.anchor === "today_start" ? "day_start" : w.anchor === "today_end" ? "day_end" : "instant" };
  }
  throw invalid();
}

/** Calendar arithmetic over a model-selected window; no language classification. */
function rollingWindowStart(end: number, window: TemporalWindow, zone: string): number {
  const seconds = window.unit === "second" ? 1 : window.unit === "minute" ? 60 : window.unit === "hour" ? 3600 : undefined;
  if (seconds !== undefined) return end - window.count * seconds * 1000;
  const [year, month, day] = localDateAt(end, zone).split("-").map(Number);
  let date: string;
  if (window.unit === "day" || window.unit === "week") date = new Date(Date.UTC(year!, month! - 1, day! - window.count * (window.unit === "week" ? 7 : 1))).toISOString().slice(0, 10);
  else {
    const width = window.unit === "year" ? 12 : window.unit === "quarter" ? 3 : 1;
    const first = new Date(Date.UTC(year!, month! - 1 - window.count * width, 1));
    const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    date = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(day!, lastDay))).toISOString().slice(0, 10);
  }
  startOfLocalDay(date, zone);
  return localAnniversary(end, date, zone);
}

export function resolveTemporalScope(value: unknown, clock: RuntimeClock, userInputs: readonly string[]): ResolvedTemporalScope {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TemporalScopeFieldError("temporalScope must be an object", [planDiagnostic("temporalScope", value, "a shared temporal specification object")]);
  const spec = value as Record<string, unknown>;
  const unknownFields = Object.keys(spec).filter(key => !Object.hasOwn(TEMPORAL_SCOPE_SPEC_SCHEMA.properties, key));
  if (unknownFields.length) throw new TemporalScopeFieldError("Remove unknown temporal fields without changing the selected interpretation.",
    unknownFields.map(key => planDiagnosticAt(["temporalScope", key], spec[key], "remove this unknown temporal field")));
  if (typeof spec.expression !== "string" || spec.expression.length === 0 || spec.expression.length > 240) throw new TemporalScopeFieldError("temporalScope.expression must quote the current or selected prior user's time requirement exactly", "expression", spec.expression, "a nonempty authorized quote up to 240 characters");
  // Models often omit typographic spaces around Han characters or numbers.
  // Anchor those equivalent spellings back to the actual user substring;
  // never normalize away word boundaries (e.g. 'not able' != 'notable').
  const parts = spec.expression.trim().split(/(\s+)/u);
  const flexible = /[\p{Script=Han}\d]/u;
  const pattern = parts.map((part, index) => /^\s+$/u.test(part)
    ? (flexible.test(parts[index - 1]?.slice(-1) ?? "") || flexible.test(parts[index + 1]?.slice(0, 1) ?? "") ? "\\s*" : "\\s+")
    : [...part].map((char) => flexible.test(char) ? `\\s*${char}\\s*` : char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("")).join("");
  // A one-digit month/day must not bind to the prefix of a longer number
  // (e.g. "2026-1" in "2026-10"). Keep non-calendar quotations unchanged.
  const quote = spec.expression.trim();
  const fixed = civilPeriodPatterns.some(rule => rule.test(quote));
  const left = fixed && /^[0-9０-９]/u.test(quote) ? "(?<![0-9０-９])" : "";
  const right = fixed && /[0-9０-９]$/u.test(quote) ? "(?![0-9０-９])" : "";
  const matcher = new RegExp(left + pattern + right, "u");
  const expression = userInputs.map(input => input.match(matcher)?.[0].trim()).find(Boolean);
  if (!expression) throw new TemporalScopeFieldError(`temporalScope.expression must quote one contiguous current or selected prior user's time requirement. Rejected expression: ${JSON.stringify(spec.expression)}. Do not combine separated clauses or add interpretation.`,
    "expression", spec.expression, "one contiguous authorized user time quote; preserve the other intent decisions");
  return compileTemporalScope(spec, clock, expression, { userInputs });
}

/** Compile a Resolver decision. Its display text is never interpreted. */
export function compileResolverTemporalScope(spec: Readonly<Record<string, unknown> & { expression: string }>, clock: RuntimeClock): ResolvedTemporalScope {
  try { return compileTemporalScope(spec, clock, spec.expression); }
  catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new TemporalScopeFieldError("The selected window has no valid civil boundary in this time zone", "window", spec.window,
      "a valid nonempty window supported in the selected IANA time zone");
  }
}

function compileTemporalScope(submittedSpecification: Record<string, unknown>, clock: RuntimeClock, expression: string,
  grounding?: { readonly userInputs: readonly string[] }): ResolvedTemporalScope {
  let spec = submittedSpecification;
  const timeZone = spec.timeZone === undefined ? clock.timeZone : String(spec.timeZone);
  try { localDateAt(Date.parse(clock.anchorDateTimeIso), timeZone); }
  catch { throw new TemporalScopeFieldError("Invalid temporal time zone", "timeZone", spec.timeZone, "an authorized valid IANA time zone, or omit to use the Run time zone"); }
  let selectedWindow: TemporalWindow | undefined;
  if (spec.window !== undefined) {
    if (Object.keys(spec).some(key => !["expression", "timeZone", "window"].includes(key))) {
      throw new TemporalScopeFieldError("Use the selected window alone; do not also calculate legacy offsets or dates.", [
        planDiagnostic("temporalScope", spec, "expression, optional timeZone, and one window; Runtime derives source and bounds")]);
    }
    selectedWindow = readTemporalWindow(spec.window);
    const w = selectedWindow;
    if (w.kind === "calendar") {
      const keys = w.unit === "day" ? ["startDayOffset", "endDayOffset"] : w.unit === "month" ? ["startMonthOffset", "endMonthOffset"] : ["startPeriodOffset", "endPeriodOffset"];
      spec = { expression, timeZone, basis: "runtime_clock", alignment: "calendar_" + w.unit, periodShape: "range",
        [keys[0]!]: w.offset! - w.count + 1, ...(w.end === "instant" ? { endAtReferenceInstant: true } : { [keys[1]!]: w.offset! + 1 }) };
    } else spec = { expression, timeZone, basis: "runtime_clock", alignment: w.unit === "year" ? "rolling_year" : "elapsed_seconds" };
  }
  let start: number;
  let end: number;
  if (spec.periodShape !== undefined && spec.periodShape !== "single" && spec.periodShape !== "range") throw new TemporalScopeFieldError("Unknown temporal periodShape", "periodShape", spec.periodShape, "single, range, or omit when not applicable");
  // Independent legacy recovery proposals can carry an authorized literal.
  // Resolver carries the selected civil period as a distinct, typed operand.
  let civil: ReturnType<typeof fixedCivilPeriod>;
  const civilLiteral = grounding ? expression : spec.period as string | undefined;
  if (civilLiteral !== undefined) {
    const field = grounding ? "expression" : "period";
    try { civil = fixedCivilPeriod(civilLiteral, timeZone); }
    catch { throw new ImmediateTemporalScopeFieldError("Invalid fixed civil date", field, civilLiteral, "a valid complete civil date"); }
    if (!grounding && !civil) throw new TemporalScopeFieldError("Invalid civil period", field, civilLiteral,
      "one complete calendar date, month, quarter, half year or year");
  }
  if (spec.basis === undefined && (civil || typeof spec.startInclusive === "string" && typeof spec.endExclusive === "string")) spec = { ...spec, basis: "user_explicit" };
  const completedDayOffset = grounding ? relativeDayOffsets.get(expression) : undefined;
  if (completedDayOffset !== undefined && Object.keys(spec).every(key => key === "expression" || key === "timeZone")) {
    spec = { ...spec, basis: "runtime_clock", alignment: "calendar_day", periodShape: "single", startDayOffset: completedDayOffset };
  }
  if (grounding && spec.basis === "runtime_clock" && timeZone !== clock.timeZone && !grounding.userInputs.some(input => input.includes(timeZone))) {
    throw new ImmediateTemporalScopeFieldError("A different temporal timeZone must be explicitly requested by the user", "timeZone", spec.timeZone, "omit to use the Run time zone, or use an explicitly authorized IANA zone");
  }
  const literalConflict = () => {
    const diagnostics = [planDiagnostic("temporalScope.basis", spec.basis, "use user_explicit for the quoted fixed calendar period")];
    for (const key of relativeOffsetFields) {
      if (spec[key] !== undefined) diagnostics.push(planDiagnostic(`temporalScope.${key}`, spec[key], "remove this relative field; Runtime derives the literal boundaries"));
    }
    if (spec.alignment !== undefined && spec.alignment !== civil!.alignment) diagnostics.push(planDiagnostic("temporalScope.alignment", spec.alignment, "remove the conflicting alignment"));
    for (const key of ["startInclusive", "endExclusive"]) {
      if (spec[key] !== undefined) diagnostics.push(planDiagnostic(`temporalScope.${key}`, spec[key], "remove this bound; Runtime derives the literal boundaries"));
    }
    return new ImmediateTemporalScopeFieldError("The supplied interpretation conflicts with the quoted fixed calendar period. Correct these fields together; preserve all other intent decisions.", diagnostics);
  };
  const controlsError = (message: string, keys: readonly string[]) => new TemporalScopeFieldError(message,
    keys.map(key => planDiagnostic(`temporalScope.${key}`, spec[key],
      ((TEMPORAL_SCOPE_SPEC_SCHEMA.properties as Record<string, { description?: string }>)[key]?.description ?? "a field consistent with the selected complete interval form"))));
  try {
    if (spec.basis === "user_explicit") {
      const diagnostics: PlanDiagnostic[] = [];
      const diagnose = (key: string, expected: string) => {
        diagnostics.push(planDiagnostic(`temporalScope.${key}`, spec[key], expected));
      };
      for (const key of relativeOffsetFields) {
        if (spec[key] !== undefined) diagnose(key, "remove this relative field from the explicit interval");
      }
      if (spec.alignment !== undefined && (!civil || spec.alignment !== civil.alignment)) {
        diagnose("alignment", "remove alignment from this explicit interval");
      }
      if (!civil) {
        if (spec.periodShape === "single") diagnose("periodShape", "remove single for a non-literal explicit interval");
        for (const key of ["startInclusive", "endExclusive"]) {
          try { parseOffsetTimestamp(spec[key]); }
          catch { diagnose(key, "provide the corresponding RFC3339 boundary with offset from the quoted interval"); }
        }
      } else if (spec.startInclusive !== undefined || spec.endExclusive !== undefined) {
        // Explicit boundaries are optional as a pair for a literal unit.
        // When the pair disagrees, removing both restores the quoted unit.
        let matches = false;
        try { matches = parseOffsetTimestamp(spec.startInclusive) === civil.start && parseOffsetTimestamp(spec.endExclusive) === civil.end; }
        catch { /* incomplete or malformed pair */ }
        if (!matches) {
          for (const key of ["startInclusive", "endExclusive"]) {
            if (spec[key] !== undefined) diagnose(key, "remove this bound so Runtime derives the pair from the quoted calendar unit");
          }
        }
      }
      if (diagnostics.length) throw new TemporalScopeFieldError("Correct the diagnosed fields together for the quoted explicit interval.", diagnostics);
    }
    // A rolling unit already determines both bounds. Diagnose the whole invalid
    // combination before calendar-shape checks so one edit preserves the chosen
    // interpretation, quote and immutable clock.
    if (spec.basis === "runtime_clock" && spec.alignment === "rolling_year") {
      const invalid = [...(spec.periodShape === "single" ? ["periodShape"] : []),
        ...relativeOffsetFields.filter(key => spec[key] !== undefined),
        ...["startInclusive", "endExclusive"].filter(key => spec[key] !== undefined)];
      if (invalid.length) throw new TemporalScopeFieldError(
        "rolling_year derives both bounds from the prior local calendar anniversary through the reference instant",
        invalid.map(key => planDiagnostic(`temporalScope.${key}`, spec[key],
          "remove this field; preserve rolling_year, the exact quote and the Run clock")));
    }
    if (spec.basis === "runtime_clock" && spec.periodShape === "single" && !["calendar_day", "calendar_month", "calendar_quarter", "calendar_year"].includes(String(spec.alignment))) {
      throw controlsError("A single period requires a runtime-clock calendar alignment", ["alignment"]);
    }
    if (spec.basis === "runtime_clock" && spec.periodShape === "single" && ["endPeriodOffset", "endMonthOffset", "endDayOffset", "endAtReferenceInstant"].some(key => spec[key] !== undefined)) {
      throw controlsError("A single period derives its exclusive end; omit end offsets and endAtReferenceInstant", ["periodShape", ...["endPeriodOffset", "endMonthOffset", "endDayOffset", "endAtReferenceInstant"].filter(key => spec[key] !== undefined)]);
    }
    if (spec.basis === "runtime_clock") {
      if (!["calendar_month", "calendar_year", "calendar_quarter", "rolling_year"].includes(String(spec.alignment)) && (spec.startMonthOffset !== undefined || spec.endMonthOffset !== undefined)) throw new TemporalScopeFieldError(
        "Month offsets require calendar_month alignment", "alignment", spec.alignment,
        "calendar_month for the submitted natural-month offsets; preserve the quoted expression, offsets, clock and all other intent fields");
      const obviousUnit = !grounding ? undefined : /^(今年|本年|去年|明年|this year|last year|next year)$/iu.test(expression) ? "calendar_year"
        : /^(本季度|上季度|下季度|this quarter|last quarter|next quarter)$/iu.test(expression) ? "calendar_quarter" : undefined;
      if (obviousUnit && spec.alignment !== obviousUnit) throw new TemporalScopeFieldError(`The quoted calendar expression requires ${obviousUnit}, not ${String(spec.alignment)}; select its calendar unit instead of calculating month offsets`,
        "alignment", spec.alignment, `the calendar unit ${obviousUnit} required by the preserved quote`);
      if (selectedWindow?.kind === "rolling") {
        const instant = Date.parse(clock.anchorDateTimeIso);
        if (selectedWindow.end === "instant") end = instant;
        else {
          const date = localDateAt(instant, timeZone);
          // Advance the civil date, never the instant by 24 hours across DST.
          const next = new Date(Date.parse(date + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10);
          end = startOfLocalDay(selectedWindow.end === "day_end" ? next : date, timeZone);
        }
        if (selectedWindow.direction === "future") {
          start = end;
          end = rollingWindowStart(start, { ...selectedWindow, count: -selectedWindow.count }, timeZone);
        } else start = rollingWindowStart(end, selectedWindow, timeZone);
      } else if (["calendar_year", "calendar_quarter", "rolling_year"].includes(String(spec.alignment))) {
        if (["startDayOffset", "endDayOffset", "startMonthOffset", "endMonthOffset", "startSecondOffset", "endSecondOffset"].some(key => spec[key] !== undefined)) throw controlsError("Calendar units use period offsets only", ["startDayOffset", "endDayOffset", "startMonthOffset", "endMonthOffset", "startSecondOffset", "endSecondOffset"].filter(key => spec[key] !== undefined));
        if (spec.endAtReferenceInstant !== undefined && typeof spec.endAtReferenceInstant !== "boolean") throw controlsError("endAtReferenceInstant must be boolean", ["endAtReferenceInstant"]);
        const rolling = spec.alignment === "rolling_year";
        const endPeriodOffset = spec.periodShape === "single" ? Number(spec.startPeriodOffset) + 1 : spec.endPeriodOffset;
        if (!rolling && spec.endAtReferenceInstant === true && spec.endPeriodOffset !== undefined) throw new TemporalScopeFieldError(
          "Use either endPeriodOffset or endAtReferenceInstant", "endPeriodOffset", spec.endPeriodOffset,
          "omit endPeriodOffset when endAtReferenceInstant is true");
        if (!rolling) validateCalendarOffsetPair(spec);
        const instant = Date.parse(clock.anchorDateTimeIso);
        const [year, month, day] = localDateAt(instant, timeZone).split("-").map(Number) as [number, number, number];
        if (rolling) {
          const lastDay = new Date(Date.UTC(year - 1, month, 0)).getUTCDate();
          const date = `${year - 1}-${String(month).padStart(2, "0")}-${String(Math.min(day, lastDay)).padStart(2, "0")}`;
          startOfLocalDay(date, timeZone); // reject a skipped civil date
          start = localAnniversary(instant, date, timeZone);
          end = instant;
        } else {
          const width = spec.alignment === "calendar_year" ? 12 : 3;
          const baseMonth = width === 12 ? 0 : Math.floor((month - 1) / 3) * 3;
          const boundary = (offset: unknown) => startOfLocalDay(new Date(Date.UTC(year, baseMonth + Number(offset) * width, 1)).toISOString().slice(0, 10), timeZone);
          start = boundary(spec.startPeriodOffset);
          end = spec.endAtReferenceInstant === true ? instant : boundary(endPeriodOffset);
        }
      } else if (spec.alignment === "elapsed_seconds") {
        validateOffsetPair(spec, "startSecondOffset", "endSecondOffset", elapsedScopeOffsetLimit, "range");
        start = Date.parse(clock.anchorDateTimeIso) + Number(spec.startSecondOffset) * 1000;
        end = Date.parse(clock.anchorDateTimeIso) + Number(spec.endSecondOffset) * 1000;
      } else if (spec.alignment === "calendar_month") {
        if (spec.startDayOffset !== undefined || spec.endDayOffset !== undefined
          || spec.startSecondOffset !== undefined || spec.endSecondOffset !== undefined) throw controlsError("Calendar-month ranges use month offsets only", ["startDayOffset", "endDayOffset", "startSecondOffset", "endSecondOffset"].filter(key => spec[key] !== undefined));
        if (spec.endAtReferenceInstant !== undefined && typeof spec.endAtReferenceInstant !== "boolean") throw controlsError("endAtReferenceInstant must be boolean", ["endAtReferenceInstant"]);
        if (spec.endAtReferenceInstant === true && spec.endMonthOffset !== undefined) throw controlsError("Use either endAtReferenceInstant or endMonthOffset, not both", ["endAtReferenceInstant", "endMonthOffset"]);
        const endMonthOffset = spec.periodShape === "single" ? Number(spec.startMonthOffset) + 1 : spec.endMonthOffset;
        validateCalendarOffsetPair(spec);
        const reference = new Date(`${localDateAt(Date.parse(clock.anchorDateTimeIso), timeZone).slice(0, 7)}-01T00:00:00Z`);
        const month = (offset: unknown) => {
          const date = new Date(reference);
          date.setUTCMonth(date.getUTCMonth() + Number(offset));
          return date.toISOString().slice(0, 10);
        };
        start = startOfLocalDay(month(spec.startMonthOffset), timeZone);
        end = spec.endAtReferenceInstant === true ? Date.parse(clock.anchorDateTimeIso) : startOfLocalDay(month(endMonthOffset), timeZone);
      } else {
        if (spec.alignment !== undefined && spec.alignment !== "calendar_day") throw controlsError("Unknown temporal alignment", ["alignment"]);
        if (spec.endAtReferenceInstant !== undefined && typeof spec.endAtReferenceInstant !== "boolean") throw controlsError("endAtReferenceInstant must be boolean", ["endAtReferenceInstant"]);
        if (spec.endAtReferenceInstant === true && spec.endDayOffset !== undefined) throw controlsError("Use either endAtReferenceInstant or endDayOffset, not both", ["endAtReferenceInstant", "endDayOffset"]);
        const endDayOffset = spec.periodShape === "single" ? Number(spec.startDayOffset) + 1 : spec.endDayOffset;
        validateCalendarOffsetPair(spec);
        const reference = Date.parse(`${localDateAt(Date.parse(clock.anchorDateTimeIso), timeZone)}T00:00:00Z`);
        const day = (offset: unknown) => new Date(reference + Number(offset) * 86_400_000).toISOString().slice(0, 10);
        start = startOfLocalDay(day(spec.startDayOffset), timeZone);
        end = spec.endAtReferenceInstant === true ? Date.parse(clock.anchorDateTimeIso) : startOfLocalDay(day(endDayOffset), timeZone);
      }
      if (spec.startInclusive !== undefined || spec.endExclusive !== undefined) throw controlsError("Relative scopes use offsets, not model-invented absolute dates", ["startInclusive", "endExclusive"].filter(key => spec[key] !== undefined));
    } else if (spec.basis === "user_explicit") {
      if (civil && spec.startInclusive === undefined && spec.endExclusive === undefined) {
        ({ start, end } = civil);
      } else {
        start = parseOffsetTimestamp(spec.startInclusive); end = parseOffsetTimestamp(spec.endExclusive);
      }
    } else throw new TemporalScopeFieldError("temporalScope.basis must be runtime_clock or user_explicit", "basis", spec.basis, TEMPORAL_SCOPE_SPEC_SCHEMA.properties.basis.description);
  } catch (error) {
    if (civil && spec.basis !== "user_explicit") throw literalConflict();
    if (civil && error instanceof TemporalScopeFieldError) throw new ImmediateTemporalScopeFieldError(error.message, error.diagnostics);
    throw error;
  }
  // Preserve legacy relative specifications only when their computed range agrees.
  if (civil && (start !== civil.start || end !== civil.end)) throw literalConflict();
  if (start >= end) {
    const fields = spec.basis === "user_explicit" ? ["startInclusive", "endExclusive"]
      : relativeOffsetFields.filter(key => spec[key] !== undefined);
    throw new ImmediateTemporalScopeFieldError("temporalScope must have startInclusive before endExclusive. Correct the submitted bounds together without changing the quote, unit, clock or other intent decisions.",
      fields.map(key => planDiagnostic(`temporalScope.${key}`, spec[key],
        `an ordered nonempty interval; ${((TEMPORAL_SCOPE_SPEC_SCHEMA.properties as Record<string, { description?: string }>)[key]?.description ?? "inclusive start must precede exclusive end")}`)));
  }
  return { expression, basis: spec.basis, timeZone,
    ...(spec.basis === "runtime_clock" ? { anchorDateTimeIso: clock.anchorDateTimeIso } : {}),
    ...(spec.basis === "runtime_clock" && spec.alignment !== undefined ? { alignment: spec.alignment as ResolvedTemporalScope["alignment"] } : {}),
    interpretationVersion: 1,
    provenance: { authority: "derived_interpretation", specification: structuredClone(submittedSpecification) },
    startInclusive: new Date(start).toISOString(), endExclusive: new Date(end).toISOString(),
  };
}

/** Adopt a correction without moving the Run clock or altering any Result. */
export function reviseTemporalScope(previous: ResolvedTemporalScope | undefined, revision: {
  readonly expectedVersion: number; readonly scope: Readonly<Record<string, unknown>>;
  readonly reason: string; readonly evidenceRefs: readonly string[];
}, clock: RuntimeClock, userInputs: readonly string[]): ResolvedTemporalScope {
  if (!previous || revision.expectedVersion !== (previous.interpretationVersion ?? 1)) throw new Error("Temporal interpretation version is stale or missing");
  if (!revision.reason.trim()) throw new Error("Temporal correction requires a reason");
  const next = resolveTemporalScope(revision.scope, clock, userInputs);
  const { corrections: _history, ...snapshot } = previous;
  return { ...next, ...(previous.targetIds ? { targetIds: previous.targetIds } : {}), interpretationVersion: revision.expectedVersion + 1,
    corrections: [...(previous.corrections ?? []), { previous: snapshot, reason: revision.reason,
      evidenceRefs: [...revision.evidenceRefs], rangeChanged: next.startInclusive !== previous.startInclusive || next.endExclusive !== previous.endExclusive || next.timeZone !== previous.timeZone }] };
}

/** Shared resolver/recovery contract: models select a unit, Runtime computes bounds. */
const temporalScopeFields = {
            window: TEMPORAL_WINDOW_SCHEMA,
            expression: { type: "string", minLength: 1, maxLength: 240, description: "Verbatim contiguous quote from the user's time requirement, preserving spaces and punctuation. Do not paraphrase or append derived dates or interpretation." },
            basis: { type: "string", enum: ["runtime_clock", "user_explicit"], description: "Use runtime_clock when the selected interval derives from the Run clock, with a unit and offsets. user_explicit is only for absolute boundaries already present in authorized user/domain input; never relabel clock-derived dates as user_explicit." },
            alignment: { type: "string", enum: ["calendar_day", "calendar_month", "calendar_quarter", "calendar_year", "rolling_year", "elapsed_seconds"], description: "Calendar units use Run-local boundaries; years/quarters use calendar_year/calendar_quarter, not month offsets. rolling_year spans the previous local calendar anniversary through now. elapsed_seconds uses offsets from the Run reference instant." },
            periodShape: { type: "string", enum: ["single", "range"], description: "Only for relative calendar units or non-literal explicit intervals; omit for fixed civil literals and rolling_year. single derives the next calendar boundary from the start offset or literal date; range uses explicit boundaries, matching offsets or a through-now flag. This is a revisable interpretation, not user confirmation." },
            timeZone: { type: "string", maxLength: 100, description: "Established IANA time zone; omit to inherit the Run zone rather than inventing one." },
            startPeriodOffset: { type: "integer", minimum: -1000, maximum: 1000, description: "For calendar_year or calendar_quarter, inclusive start relative to current period: 0=current, -1=previous. Use calendar_year for this year; never calculate month offsets for years." },
            endPeriodOffset: { type: "integer", minimum: -1000, maximum: 1000, description: "Exclusive calendar_year/quarter start: 0=current start, 1=next start. Omit when through now." },
            startDayOffset: { type: "integer", minimum: -366000, maximum: 366000, description: "Inclusive local-day start relative to today: 0=today, -1=yesterday. An N-day calendar window including today starts at -(N-1)." },
            endDayOffset: { type: "integer", minimum: -366000, maximum: 366000, description: "Exclusive local-day boundary: 0=START of today (excludes today), +1=START of tomorrow (includes today). Omit when endAtReferenceInstant=true." },
            startMonthOffset: { type: "integer", minimum: -12000, maximum: 12000, description: "For calendar_month: inclusive local month start relative to the reference month (0=current month). N month buckets including the current month start at -(N-1); N completed months start at -N and end at endMonthOffset=0. Choose according to the user's scope, never a downstream stage's preference." },
            endMonthOffset: { type: "integer", minimum: -12000, maximum: 12000, description: "For calendar_month: exclusive local month start, 0=START of current month, 1=START of next month. Omit when endAtReferenceInstant=true." },
            endAtReferenceInstant: { type: "boolean", description: "For a calendar-day, calendar-month, calendar-year or calendar-quarter interval the user asks to carry through now, use true and omit the matching end offset. Runtime ends at the immutable Run reference instant, preserving the partial current period." },
            startSecondOffset: { type: "integer", minimum: -elapsedScopeOffsetLimit, maximum: elapsedScopeOffsetLimit, description: "Inclusive elapsed-seconds offset from the Run reference instant." }, endSecondOffset: { type: "integer", minimum: -elapsedScopeOffsetLimit, maximum: elapsedScopeOffsetLimit, description: "Exclusive elapsed-seconds offset from the same reference instant." },
            startInclusive: { type: "string", pattern: offsetTimestampPattern.source, description: "Inclusive RFC3339 timestamp with offset from explicit user/domain dates, including hypothetical ranges; never replace the Run clock." }, endExclusive: { type: "string", pattern: offsetTimestampPattern.source, description: "Exclusive RFC3339 bound with offset for the same explicitly dated interval." },
} as const;

const relativeDayOffsets: ReadonlyMap<string, number> = new Map([
  ["昨天", -1], ["昨日", -1], ["前天", -2], ["yesterday", -1], ["the day before yesterday", -2],
]);

function temporalScopeVariants(boundExpression?: string) {
  const fields = temporalScopeFields;
  const common = { expression: {}, timeZone: {} };
  const relative = { basis: { const: "runtime_clock" } };
  const variant = (description: string, required: readonly string[], properties: Record<string, unknown>) => ({
    type: "object", additionalProperties: false, description,
    ...(boundExpression === undefined || required.length ? { required: [...(boundExpression === undefined ? ["expression"] : []), ...required] } : {}), properties: Object.fromEntries(Object.entries({ ...common, ...properties }).filter(([key]) => boundExpression === undefined || key !== "expression")),
  });
  const literal = { type: "string", anyOf: civilPeriodPatterns.map(pattern => ({ type: "string", pattern: pattern.source })) };
  const fixed = { expression: literal, basis: { const: "user_explicit" },
    periodShape: {}, alignment: { enum: ["calendar_day", "calendar_month", "calendar_quarter", "calendar_year"] } };
  const fixedAllowed = boundExpression === undefined || civilPeriodPatterns.some(pattern => pattern.test(boundExpression));
  return [
    ...(boundExpression === undefined || relativeDayOffsets.has(boundExpression) ? [
      variant("A named past civil day: quote the expression only; Runtime derives both local-day boundaries.", [], { expression: { enum: [...relativeDayOffsets.keys()] } }),
    ] : []),
    ...(fixedAllowed ? [variant("Complete fixed civil literal only: expression determines both boundaries; legacy controls must agree.", [], fixed),
    variant("Fixed civil literal with a legacy explicit pair; Runtime checks exact agreement.", ["basis", "startInclusive", "endExclusive"],
      { ...fixed, startInclusive: {}, endExclusive: {} })] : []),
    ...calendarScopeFamilies.flatMap(family => {
      const unit = { ...relative, alignment: { enum: [...family.alignments] } };
      const start = { minimum: -family.limit, maximum: family.limit };
      return [
        variant("One selected relative calendar period: choose unit and start position; Runtime derives the next boundary.",
          ["basis", "alignment", "periodShape", family.start],
          { ...unit, periodShape: { const: "single" }, [family.start]: { ...start, maximum: family.limit - 1 } }),
        variant("A continuous calendar range: choose both relative boundaries. Omitted shape retains legacy range semantics.",
          ["basis", "alignment", family.start, family.end],
          { ...unit, periodShape: { const: "range" }, [family.start]: start, [family.end]: {}, endAtReferenceInstant: { const: false } }),
        variant("A calendar range through the immutable Run reference instant: choose its start; do not supply an end offset.",
          ["basis", "alignment", family.start, "endAtReferenceInstant"],
          { ...unit, periodShape: { const: "range" }, [family.start]: start, endAtReferenceInstant: { const: true } }),
      ];
    }),
    variant("Rolling local anniversary: omit endAtReferenceInstant for through-now; false selects complete local days excluding the reference day. No offsets.", ["basis", "alignment"],
      { ...relative, alignment: { const: "rolling_year" }, periodShape: { const: "range" } }),
    variant("An elapsed-time range: choose both second offsets from the immutable reference instant.",
      ["basis", "alignment", "startSecondOffset", "endSecondOffset"],
      { ...relative, alignment: { const: "elapsed_seconds" }, periodShape: { const: "range" },
        startSecondOffset: {}, endSecondOffset: {} }),
    variant("An explicitly dated continuous interval: supply both offset-aware RFC3339 boundaries from authorized evidence.",
      ["basis", "startInclusive", "endExclusive"],
      { basis: { const: "user_explicit" }, periodShape: { const: "range" }, startInclusive: {}, endExclusive: {} }),
  ];
}

/** Same flat API, with complete structural choices for new model decisions.
 * Legacy direct specifications remain readable through the existing parser. */
export const TEMPORAL_SCOPE_SPEC_SCHEMA = {
  type: "object", additionalProperties: false, required: ["expression"],
  description: "Copy the time quote without computing dates. Select one complete form: fixed civil literal, relative calendar unit with position/range, rolling anniversary, elapsed interval, or authorized explicit bounds. Runtime derives the clock source and dates from your selection. Choose full periods versus through-now from user/domain evidence; neither is a default. Recurrence and multiple time roles remain separate.",
  properties: temporalScopeFields,
  anyOf: [
    ...temporalScopeVariants(),
    { type: "object", additionalProperties: false, required: ["expression", "window"], properties: { expression: temporalScopeFields.expression, timeZone: temporalScopeFields.timeZone, window: TEMPORAL_WINDOW_SCHEMA } },
  ],
} as const;

/** Model decisions omit legacy encodings and redundant source declarations. */
export const MODEL_TEMPORAL_SCOPE_SCHEMA = {
  type: "object", additionalProperties: false, required: ["expression"],
  description: "Copy the exact user time wording in expression. For a relative period choose window; never calculate dates, day counts or source labels. A complete fixed calendar year, half-year, quarter, month or date needs only expression. Explicit ranges use the two authorized bounds. Recurrence and different business time roles remain separate.",
  properties: {
    expression: temporalScopeFields.expression, timeZone: temporalScopeFields.timeZone, window: TEMPORAL_WINDOW_SCHEMA,
    startInclusive: temporalScopeFields.startInclusive, endExclusive: temporalScopeFields.endExclusive,
  },
  anyOf: [
    { type: "object", additionalProperties: false, required: ["expression", "window"],
      properties: { expression: {}, timeZone: {}, window: {} } },
    { type: "object", additionalProperties: false, required: ["expression", "startInclusive", "endExclusive"],
      properties: { expression: {}, timeZone: {}, startInclusive: {}, endExclusive: {} } },
    { type: "object", additionalProperties: false, required: ["expression"],
      properties: { expression: { anyOf: [...civilPeriodPatterns.map(pattern => ({ type: "string", pattern: pattern.source })), { enum: [...relativeDayOffsets.keys()] }] }, timeZone: temporalScopeFields.timeZone } },
  ],
} as const;

/** The confirmed quote is Runtime-owned during a versioned time correction.
 * Models choose the remaining interval controls; no relative wording is reclassified. */
export function temporalScopeCorrectionSchema(expression: string) {
  const { required: _bound, ...base } = TEMPORAL_SCOPE_SPEC_SCHEMA;
  return { ...base,
    description: "Choose a complete interval interpretation. Runtime binds the confirmed expression from the unexecuted candidate; omit expression here. Full-period versus through-now remains your evidence-based choice.",
    properties: Object.fromEntries(Object.entries(temporalScopeFields).filter(([key]) => key !== "expression")),
    anyOf: [...temporalScopeVariants(expression),
      { type: "object", additionalProperties: false, required: ["window"], properties: { timeZone: temporalScopeFields.timeZone, window: TEMPORAL_WINDOW_SCHEMA } }],

  };
}
