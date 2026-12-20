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
export function withRuntimeClock(invocation: ModelInvocation, clock: RuntimeClock, temporalScope?: ResolvedTemporalScope, recurringTime?: RecurringTimeCondition, pending?: readonly PendingTemporalRequirement[], obligations?: readonly import("../planning/contracts.ts").DeferredDecisionObligation[]): ModelInvocation {
  const addition = [
    '<runtime_time_context source="server">', JSON.stringify(clock),
    "This is the authoritative reference for relative time in this Run. Use its localDate and timeZone, not model knowledge, historical transcripts, or source timestamps, for today/now. Keep this reference across phases and midnight. A user-supplied historical or hypothetical reference is a task scope, not a change to the runtime clock. Never promote a model-inferred date into an explicit user constraint. Use received/created/modified timestamps according to the declared tool contract; keyword matches do not establish date coverage or exhaustive counts.",
    "</runtime_time_context>",
    ...(!pending?.length ? [] : ['<pending_temporal_requirements source="user-quote">', JSON.stringify(pending),
      "These requirements remain unresolved. They do not permit an unfiltered query or a claim of temporal coverage. Obtain the relevant authorized domain definitions, then use resolve_temporal_scope with the chosen shared time specification and readable formal Result IDs. Use HIL only for a missing user decision. Distinct time roles may require domain-specific bindings instead of one global interval; preserve them in evidence and Assessment.", '</pending_temporal_requirements>']),
    ...(!obligations?.length ? [] : ['<unresolved_decision_obligations source="runtime">', JSON.stringify(obligations),
      "These are unresolved local decisions. Their proposals and diagnostics are evidence of an open issue, not adopted values or permission. Continue only with work that does not depend on them; obtain evidence and resolve the issue before any affected external effect. Preserve the source and diagnostic when handing the issue to an application tool.", '</unresolved_decision_obligations>']),
    ...(temporalScope === undefined ? [] : ['<resolved_temporal_scope source="server" semantics="derived-not-user-quote">', JSON.stringify(temporalScope), "This interval is a revisable interpretation, not user confirmation. If it conflicts with the user quote or authorized domain evidence, propose planRevision.temporalScopeRevision with expectedVersion, scope, reason and evidenceRefs during recovery. Do not silently change filters or mislabel inferred bounds as user requirements. Use the active interpretation version throughout planning, evidence acquisition, aggregation, artifact production and assessment. Derive query filters and display buckets from the same startInclusive/endExclusive in timeZone; do not independently expand to extra periods, drop a boundary bucket, or switch to another interpretation in a later stage. Retain partial-period and missing-period caveats. Tool receipts must establish the requested scope and completeness before asserting exhaustive counts or zero results.", "</resolved_temporal_scope>"]),
    ...(recurringTime === undefined ? [] : ['<recurring_time_condition source="user-quote">', JSON.stringify(recurringTime), "This is a recurring condition, not a continuous date range. Preserve the quoted condition alongside any separate date range. Resolve ambiguous clock times, time zone and cross-day attribution using the task's authorized context; do not present assumptions as user-provided facts.", "</recurring_time_condition>"]),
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

export interface PendingTemporalRequirement { readonly expression: string }

export function parsePendingTemporalRequirements(value: unknown, userInputs?: readonly string[]): readonly PendingTemporalRequirement[] | undefined {
  if (!Array.isArray(value) || value.length > 8) return undefined;
  const seen = new Set<string>();
  const result: PendingTemporalRequirement[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some(key => key !== "expression")) return undefined;
    const expression = (item as Record<string, unknown>).expression;
    if (typeof expression !== "string" || !expression || expression.trim() !== expression || expression.length > 240 || seen.has(expression)
      || userInputs && !userInputs.some(input => input.includes(expression))) return undefined;
    seen.add(expression); result.push({ expression });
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
    || v.recurringTime !== undefined && !parseRecurringTimeCondition(v.recurringTime)) return undefined;
  if (v.runtimeClock !== undefined && (v.runtimeClock.schema !== "agentloop.runtimeClock/v1" || v.runtimeClock.source !== "runtime"
    || !Number.isFinite(Date.parse(v.runtimeClock.anchorDateTimeIso)) || typeof v.runtimeClock.timeZone !== "string")) return undefined;
  return v;
}

export function parseRecurringTimeCondition(value: unknown, userInputs?: readonly string[]): RecurringTimeCondition | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "kind" && key !== "expression") || record.kind !== "recurring"
    || typeof record.expression !== "string" || record.expression.trim() !== record.expression || !record.expression || record.expression.length > 240) return undefined;
  if (userInputs !== undefined && !userInputs.some((input) => input.includes(record.expression as string))) return undefined;
  return { kind: "recurring", expression: record.expression };
}

export interface ResolvedTemporalScope {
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

export function parseResolvedTemporalScope(value: unknown): ResolvedTemporalScope | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.expression !== "string" || !record.expression || (record.basis !== "runtime_clock" && record.basis !== "user_explicit") || typeof record.timeZone !== "string"
    || typeof record.startInclusive !== "string" || typeof record.endExclusive !== "string" || !Number.isFinite(Date.parse(record.startInclusive)) || !(Date.parse(record.startInclusive) < Date.parse(record.endExclusive))) return undefined;
  try { parseOffsetTimestamp(record.startInclusive); parseOffsetTimestamp(record.endExclusive); localDateAt(Date.parse(record.startInclusive), record.timeZone); } catch { return undefined; }
  if (record.interpretationVersion !== undefined && (!Number.isSafeInteger(record.interpretationVersion) || Number(record.interpretationVersion) < 1)) return undefined;
  if (record.corrections !== undefined && !Array.isArray(record.corrections)) return undefined;
  if (record.basis === "runtime_clock" && (typeof record.anchorDateTimeIso !== "string" || !Number.isFinite(Date.parse(record.anchorDateTimeIso)))) return undefined;
  return value as ResolvedTemporalScope;
}

/** ISO civil dates in intent are user-owned literals, not clock-derived claims.
 * Computed dates belong only in the separately typed temporal scope. */
export function assertNoInferredCalendarDates(fields: readonly string[], userInputs: readonly string[]): void {
  const literalDates = new Set(userInputs.flatMap((input) => input.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? []));
  if (fields.some((field) => (field.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? []).some((date) => !literalDates.has(date)))) {
    throw new Error("Keep runtime-derived ISO dates out of effectiveGoal, taskIntent purposes and userConstraints. Preserve the user's relative wording there; put computed dates only in temporalScope.");
  }
}

// Convert a civil day boundary in an IANA zone without treating every day as
// 24 hours. Searching UTC instants also handles non-hour offsets and DST.
export function startOfLocalDay(date: string, timeZone: string): number {
  const nominal = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(nominal) || new Date(nominal).toISOString().slice(0, 10) !== date) throw new Error("Invalid calendar date");
  let low = nominal - 36 * 3_600_000;
  let high = nominal + 36 * 3_600_000;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (localDateAt(mid, timeZone) < date) low = mid + 1;
    else high = mid;
  }
  if (localDateAt(low, timeZone) !== date) throw new Error("Calendar date does not exist in this time zone");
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
  if (shifted === undefined) throw new Error("Calendar anniversary does not exist in this time zone");
  return shifted;
}

/** One literal grammar shared by parser and model schema; never scans a sentence. */
const civilPeriodPatterns = [
  /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/u,
  /^(\d{4})\s*年(?:\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*日)?)?$/u,
];
/** Only complete civil-date literals. Free-form language and fiscal periods stay model-owned. */
function fixedCivilPeriod(quote: string, zone: string) {
  const match = civilPeriodPatterns.map(pattern => pattern.exec(quote)).find(Boolean);
  if (!match) return undefined;
  const [, year, month, day] = match;
  const first = `${year}-${(month ?? "1").padStart(2, "0")}-${(day ?? "1").padStart(2, "0")}`;
  const start = startOfLocalDay(first, zone);
  const next = new Date(first + "T00:00:00Z");
  if (day) next.setUTCDate(next.getUTCDate() + 1);
  else if (month) next.setUTCMonth(next.getUTCMonth() + 1);
  else next.setUTCFullYear(next.getUTCFullYear() + 1);
  return { start, end: startOfLocalDay(next.toISOString().slice(0, 10), zone),
    alignment: day ? "calendar_day" : month ? "calendar_month" : "calendar_year" };
}

const relativeOffsetFields = ["startPeriodOffset", "endPeriodOffset", "startMonthOffset", "endMonthOffset", "startDayOffset", "endDayOffset", "startSecondOffset", "endSecondOffset", "endAtReferenceInstant"] as const;

const elapsedScopeOffsetLimit = 31_622_400_000;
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

export function resolveTemporalScope(value: unknown, clock: RuntimeClock, userInputs: readonly string[]): ResolvedTemporalScope {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TemporalScopeFieldError("temporalScope must be an object", [planDiagnostic("temporalScope", value, "a shared temporal specification object")]);
  const submittedSpecification = value as Record<string, unknown>;
  let spec = submittedSpecification;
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
  const expression = userInputs.map((input) => input.match(new RegExp(pattern, "u"))?.[0].trim()).find((quote) => quote);
  if (!expression) throw new TemporalScopeFieldError(`temporalScope.expression must quote one contiguous current or selected prior user's time requirement. Rejected expression: ${JSON.stringify(spec.expression)}. Do not combine separated clauses or add interpretation.`,
    "expression", spec.expression, "one contiguous authorized user time quote; preserve the other intent decisions");
  const timeZone = spec.timeZone === undefined ? clock.timeZone : String(spec.timeZone);
  try { localDateAt(Date.parse(clock.anchorDateTimeIso), timeZone); }
  catch { throw new TemporalScopeFieldError("Invalid temporal time zone", "timeZone", spec.timeZone, "an authorized valid IANA time zone, or omit to use the Run time zone"); }
  let start: number;
  let end: number;
  if (spec.periodShape !== undefined && spec.periodShape !== "single" && spec.periodShape !== "range") throw new TemporalScopeFieldError("Unknown temporal periodShape", "periodShape", spec.periodShape, "single, range, or omit when not applicable");
  // Shape is an interpretation, not permission to bypass the authorized literal.
  let civil: ReturnType<typeof fixedCivilPeriod>;
  try { civil = fixedCivilPeriod(expression, timeZone); }
  catch { throw new ImmediateTemporalScopeFieldError("Invalid fixed civil date", "expression", spec.expression, "a valid complete civil date from the authorized user quote; do not invent a replacement"); }
  if (civil && spec.basis === undefined) spec = { ...spec, basis: "user_explicit" };
  if (spec.basis === "runtime_clock" && timeZone !== clock.timeZone && !userInputs.some(input => input.includes(timeZone))) {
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
      const obviousUnit = /^(今年|本年|去年|明年|this year|last year|next year)$/iu.test(expression) ? "calendar_year"
        : /^(本季度|上季度|下季度|this quarter|last quarter|next quarter)$/iu.test(expression) ? "calendar_quarter" : undefined;
      if (obviousUnit && spec.alignment !== obviousUnit) throw new TemporalScopeFieldError(`The quoted calendar expression requires ${obviousUnit}, not ${String(spec.alignment)}; select its calendar unit instead of calculating month offsets`,
        "alignment", spec.alignment, `the calendar unit ${obviousUnit} required by the preserved quote`);
      if (["calendar_year", "calendar_quarter", "rolling_year"].includes(String(spec.alignment))) {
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
    } else throw new TemporalScopeFieldError("temporalScope.basis must be runtime_clock or user_explicit", "basis", spec.basis, "runtime_clock or user_explicit from the quoted time requirement");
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
  return { ...next, interpretationVersion: revision.expectedVersion + 1,
    corrections: [...(previous.corrections ?? []), { previous: snapshot, reason: revision.reason,
      evidenceRefs: [...revision.evidenceRefs], rangeChanged: next.startInclusive !== previous.startInclusive || next.endExclusive !== previous.endExclusive }] };
}

/** Shared resolver/recovery contract: models select a unit, Runtime computes bounds. */
const temporalScopeFields = {
            expression: { type: "string", minLength: 1, maxLength: 240, description: "Verbatim contiguous quote from the user's time requirement, preserving spaces and punctuation. Do not paraphrase or append derived dates or interpretation." },
            basis: { type: "string", enum: ["runtime_clock", "user_explicit"] },
            alignment: { type: "string", enum: ["calendar_day", "calendar_month", "calendar_quarter", "calendar_year", "rolling_year", "elapsed_seconds"] },
            periodShape: { type: "string", enum: ["single", "range"], description: "Only for relative calendar units or non-literal explicit intervals; omit for fixed civil literals and rolling_year. single derives the next calendar boundary from the start offset or literal date; range uses explicit boundaries, matching offsets or a through-now flag. This is a revisable interpretation, not user confirmation." },
            timeZone: { type: "string", maxLength: 100 },
            startPeriodOffset: { type: "integer", minimum: -1000, maximum: 1000, description: "For calendar_year or calendar_quarter, inclusive start relative to current period: 0=current, -1=previous. Use calendar_year for this year; never calculate month offsets for years." },
            endPeriodOffset: { type: "integer", minimum: -1000, maximum: 1000, description: "Exclusive calendar_year/quarter start: 0=current start, 1=next start. Omit when through now." },
            startDayOffset: { type: "integer", minimum: -366000, maximum: 366000, description: "Inclusive local-day start relative to today: 0=today, -1=yesterday. An N-day calendar window including today starts at -(N-1)." },
            endDayOffset: { type: "integer", minimum: -366000, maximum: 366000, description: "Exclusive local-day boundary: 0=START of today (excludes today), +1=START of tomorrow (includes today). Omit when endAtReferenceInstant=true." },
            startMonthOffset: { type: "integer", minimum: -12000, maximum: 12000, description: "For calendar_month: inclusive local month start relative to the reference month (0=current month). N month buckets including the current month start at -(N-1); N completed months start at -N and end at endMonthOffset=0. Choose according to the user's scope, never a downstream stage's preference." },
            endMonthOffset: { type: "integer", minimum: -12000, maximum: 12000, description: "For calendar_month: exclusive local month start, 0=START of current month, 1=START of next month. Omit when endAtReferenceInstant=true." },
            endAtReferenceInstant: { type: "boolean", description: "For a calendar-day, calendar-month, calendar-year or calendar-quarter interval the user asks to carry through now, use true and omit the matching end offset. Runtime ends at the immutable Run reference instant, preserving the partial current period." },
            startSecondOffset: { type: "integer", minimum: -elapsedScopeOffsetLimit, maximum: elapsedScopeOffsetLimit }, endSecondOffset: { type: "integer", minimum: -elapsedScopeOffsetLimit, maximum: elapsedScopeOffsetLimit },
            startInclusive: { type: "string", pattern: offsetTimestampPattern.source }, endExclusive: { type: "string", pattern: offsetTimestampPattern.source },
} as const;

function temporalScopeVariants() {
  const fields = temporalScopeFields;
  const common = { expression: {}, timeZone: {} };
  const relative = { basis: { const: "runtime_clock" } };
  const variant = (description: string, required: readonly string[], properties: Record<string, unknown>) => ({
    type: "object", additionalProperties: false, description,
    required: ["expression", ...required], properties: { ...common, ...properties },
  });
  const literal = { type: "string", anyOf: civilPeriodPatterns.map(pattern => ({ type: "string", pattern: pattern.source })) };
  const fixed = { expression: literal, basis: { const: "user_explicit" },
    periodShape: {}, alignment: { enum: ["calendar_day", "calendar_month", "calendar_year"] } };
  return [
    variant("Complete fixed civil literal only: expression determines both boundaries; legacy controls must agree.", [], fixed),
    variant("Fixed civil literal with a legacy explicit pair; Runtime checks exact agreement.", ["basis", "startInclusive", "endExclusive"],
      { ...fixed, startInclusive: {}, endExclusive: {} }),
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
    variant("Rolling local calendar anniversary through now; no calendar offsets or end flag.", ["basis", "alignment"],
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

/** Same flat API, with complete and disjoint structural choices for new model decisions.
 * Legacy direct specifications remain readable through the existing parser. */
export const TEMPORAL_SCOPE_SPEC_SCHEMA = {
  type: "object", additionalProperties: false, required: ["expression"],
  description: "Choose one complete interval form. Expression-only is valid only for a complete fixed civil year/month/day literal. Relative periods need basis, unit and the selected single/range/through-now fields. Choose full periods versus through-now from user/domain evidence; neither is a default. Recurrence and incompatible time roles use their existing separate contracts.",
  properties: temporalScopeFields,
  anyOf: temporalScopeVariants(),
} as const;
