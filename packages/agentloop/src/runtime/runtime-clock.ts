import { appendDynamicPromptSection } from "./prompt-sections.ts";
import type { ModelInvocation } from "./contracts.ts";
import { planDiagnostic, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";

/** Parser-owned locations, not diagnostics inferred from an error message. */
export class TemporalScopeFieldError extends Error {
  readonly diagnostics: readonly PlanDiagnostic[];
  constructor(message: string, field: string, value: unknown, expected: string) {
    super(message); this.diagnostics = [planDiagnostic(`temporalScope.${field}`, value, expected)];
  }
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

export function parseOffsetTimestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) throw new Error("Time bounds require valid RFC3339 timestamps with explicit offsets");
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
export function withRuntimeClock(invocation: ModelInvocation, clock: RuntimeClock, temporalScope?: ResolvedTemporalScope, recurringTime?: RecurringTimeCondition): ModelInvocation {
  const addition = [
    '<runtime_time_context source="server">', JSON.stringify(clock),
    "This is the authoritative reference for relative time in this Run. Use its localDate and timeZone, not model knowledge, historical transcripts, or source timestamps, for today/now. Keep this reference across phases and midnight. A user-supplied historical or hypothetical reference is a task scope, not a change to the runtime clock. Never promote a model-inferred date into an explicit user constraint. Use received/created/modified timestamps according to the declared tool contract; keyword matches do not establish date coverage or exhaustive counts.",
    "</runtime_time_context>",
    ...(temporalScope === undefined ? [] : ['<resolved_temporal_scope source="server" semantics="derived-not-user-quote">', JSON.stringify(temporalScope), "This interval is a revisable interpretation, not user confirmation. If it conflicts with the user quote or authorized domain evidence, propose planRevision.temporalScopeRevision with expectedVersion, scope, reason and evidenceRefs during recovery. Do not silently change filters or mislabel inferred bounds as user requirements. Use the active interpretation version throughout planning, evidence acquisition, aggregation, artifact production and assessment. Derive query filters and display buckets from the same startInclusive/endExclusive in timeZone; do not independently expand to extra periods, drop a boundary bucket, or switch to another interpretation in a later stage. Retain partial-period and missing-period caveats. Tool receipts must establish the requested scope and completeness before asserting exhaustive counts or zero results.", "</resolved_temporal_scope>"]),
    ...(recurringTime === undefined ? [] : ['<recurring_time_condition source="user-quote">', JSON.stringify(recurringTime), "This is a recurring condition, not a continuous date range. Preserve the quoted condition alongside any separate date range. Resolve ambiguous clock times, time zone and cross-day attribution using the task's authorized context; do not present assumptions as user-provided facts.", "</recurring_time_condition>"]),
  ].join("\n");
  const represented = appendDynamicPromptSection(invocation.systemPrompt, invocation.systemPromptSections, "system.runtimeTime", addition);
  return { ...invocation, systemPrompt: represented.content,
    ...(represented.promptSections === undefined ? {} : { systemPromptSections: represented.promptSections }) };
}

/** A user-quoted recurring condition; its business interpretation is not a Runtime clock calculation. */
export interface RecurringTimeCondition {
  readonly kind: "recurring";
  readonly expression: string;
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

export function resolveTemporalScope(value: unknown, clock: RuntimeClock, userInputs: readonly string[]): ResolvedTemporalScope {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("temporalScope must be an object");
  const spec = value as Record<string, unknown>;
  if (typeof spec.expression !== "string" || spec.expression.length === 0 || spec.expression.length > 240) throw new Error("temporalScope.expression must quote the current or selected prior user's time requirement exactly");
  // Models often omit typographic spaces around Han characters or numbers.
  // Anchor those equivalent spellings back to the actual user substring;
  // never normalize away word boundaries (e.g. 'not able' != 'notable').
  const parts = spec.expression.trim().split(/(\s+)/u);
  const flexible = /[\p{Script=Han}\d]/u;
  const pattern = parts.map((part, index) => /^\s+$/u.test(part)
    ? (flexible.test(parts[index - 1]?.slice(-1) ?? "") || flexible.test(parts[index + 1]?.slice(0, 1) ?? "") ? "\\s*" : "\\s+")
    : [...part].map((char) => flexible.test(char) ? `\\s*${char}\\s*` : char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("")).join("");
  const expression = userInputs.map((input) => input.match(new RegExp(pattern, "u"))?.[0].trim()).find((quote) => quote);
  if (!expression) throw new Error(`temporalScope.expression must quote one contiguous current or selected prior user's time requirement. Rejected expression: ${JSON.stringify(spec.expression)}. Do not combine separated clauses or add interpretation.`);
  const timeZone = spec.timeZone === undefined ? clock.timeZone : String(spec.timeZone);
  localDateAt(Date.parse(clock.anchorDateTimeIso), timeZone); // validate IANA zone
  let start: number;
  let end: number;
  if (spec.periodShape !== undefined && spec.periodShape !== "single" && spec.periodShape !== "range") throw new Error("Unknown temporal periodShape");
  if (spec.periodShape === "single" && (spec.basis !== "runtime_clock"
    || !["calendar_day", "calendar_month", "calendar_quarter", "calendar_year"].includes(String(spec.alignment)))) {
    throw new Error("A single period requires a runtime-clock calendar alignment");
  }
  if (spec.periodShape === "single" && ["endPeriodOffset", "endMonthOffset", "endDayOffset", "endAtReferenceInstant"].some(key => spec[key] !== undefined)) {
    throw new Error("A single period derives its exclusive end; omit end offsets and endAtReferenceInstant");
  }
  if (spec.basis === "runtime_clock") {
    if (timeZone !== clock.timeZone && !userInputs.some((input) => input.includes(timeZone))) throw new Error("A different temporal timeZone must be explicitly requested by the user");
    if (!["calendar_month", "calendar_year", "calendar_quarter", "rolling_year"].includes(String(spec.alignment)) && (spec.startMonthOffset !== undefined || spec.endMonthOffset !== undefined)) throw new TemporalScopeFieldError(
      "Month offsets require calendar_month alignment", "alignment", spec.alignment,
      "calendar_month for the submitted natural-month offsets; preserve the quoted expression, offsets, clock and all other intent fields");
    const obviousUnit = /^(今年|本年|去年|明年|this year|last year|next year)$/iu.test(expression) ? "calendar_year"
      : /^(本季度|上季度|下季度|this quarter|last quarter|next quarter)$/iu.test(expression) ? "calendar_quarter" : undefined;
    if (obviousUnit && spec.alignment !== obviousUnit) throw new TemporalScopeFieldError(`The quoted calendar expression requires ${obviousUnit}, not ${String(spec.alignment)}; select its calendar unit instead of calculating month offsets`,
      "alignment", spec.alignment, `the calendar unit ${obviousUnit} required by the preserved quote`);
    if (["calendar_year", "calendar_quarter", "rolling_year"].includes(String(spec.alignment))) {
      if (["startDayOffset", "endDayOffset", "startMonthOffset", "endMonthOffset", "startSecondOffset", "endSecondOffset"].some(key => spec[key] !== undefined)) throw new Error("Calendar units use period offsets only");
      if (spec.endAtReferenceInstant !== undefined && typeof spec.endAtReferenceInstant !== "boolean") throw new Error("endAtReferenceInstant must be boolean");
      const rolling = spec.alignment === "rolling_year";
      if (rolling && (spec.startPeriodOffset !== undefined || spec.endPeriodOffset !== undefined || spec.endAtReferenceInstant !== undefined)) {
        const field = spec.startPeriodOffset !== undefined ? "startPeriodOffset" : spec.endPeriodOffset !== undefined ? "endPeriodOffset" : "endAtReferenceInstant";
        throw new TemporalScopeFieldError("rolling_year is the prior local calendar anniversary through the reference instant", field,
          spec[field], "omit calendar offsets and endAtReferenceInstant for rolling_year");
      }
      const endPeriodOffset = spec.periodShape === "single" ? Number(spec.startPeriodOffset) + 1 : spec.endPeriodOffset;
      const offsets = rolling ? [] : [spec.startPeriodOffset, ...(spec.endAtReferenceInstant === true ? [] : [endPeriodOffset])];
      if (!rolling && (!Number.isSafeInteger(spec.startPeriodOffset) || Math.abs(Number(spec.startPeriodOffset)) > 1000)) throw new TemporalScopeFieldError(
        "Calendar periods require an integer startPeriodOffset", "startPeriodOffset", spec.startPeriodOffset,
        "an integer from -1000 to 1000; preserve the quoted interval and all other intent fields");
      if (!rolling && spec.endAtReferenceInstant === true && spec.endPeriodOffset !== undefined) throw new TemporalScopeFieldError(
        "Use either endPeriodOffset or endAtReferenceInstant", "endPeriodOffset", spec.endPeriodOffset,
        "omit endPeriodOffset when endAtReferenceInstant is true");
      if (!rolling && spec.endAtReferenceInstant !== true
        && (!Number.isSafeInteger(endPeriodOffset) || Math.abs(Number(endPeriodOffset)) > 1000)) throw new TemporalScopeFieldError(
          "Calendar periods require an integer endPeriodOffset or endAtReferenceInstant=true", "endPeriodOffset", spec.endPeriodOffset,
          "an integer from -1000 to 1000, or set endAtReferenceInstant=true when the user requested a range through now");
      if (!offsets.every(offset => Number.isSafeInteger(offset) && Math.abs(Number(offset)) <= 1000)) throw new Error("Calendar periods require integer startPeriodOffset/endPeriodOffset");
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
      const offsets = [spec.startSecondOffset, spec.endSecondOffset];
      if (!offsets.every((offset) => Number.isSafeInteger(offset) && Math.abs(offset as number) <= 31_622_400_000)) throw new Error("Elapsed ranges require integer startSecondOffset/endSecondOffset");
      start = Date.parse(clock.anchorDateTimeIso) + Number(spec.startSecondOffset) * 1000;
      end = Date.parse(clock.anchorDateTimeIso) + Number(spec.endSecondOffset) * 1000;
    } else if (spec.alignment === "calendar_month") {
      if (spec.startDayOffset !== undefined || spec.endDayOffset !== undefined
        || spec.startSecondOffset !== undefined || spec.endSecondOffset !== undefined) throw new Error("Calendar-month ranges use month offsets only");
      if (spec.endAtReferenceInstant !== undefined && typeof spec.endAtReferenceInstant !== "boolean") throw new Error("endAtReferenceInstant must be boolean");
      if (spec.endAtReferenceInstant === true && spec.endMonthOffset !== undefined) throw new Error("Use either endAtReferenceInstant or endMonthOffset, not both");
      const endMonthOffset = spec.periodShape === "single" ? Number(spec.startMonthOffset) + 1 : spec.endMonthOffset;
      const offsets = [spec.startMonthOffset, ...(spec.endAtReferenceInstant === true ? [] : [endMonthOffset])];
      if (!offsets.every((offset) => Number.isSafeInteger(offset) && Math.abs(offset as number) <= 12_000)) throw new Error("Relative calendar-month ranges require integer startMonthOffset/endMonthOffset");
      const reference = new Date(`${localDateAt(Date.parse(clock.anchorDateTimeIso), timeZone).slice(0, 7)}-01T00:00:00Z`);
      const month = (offset: unknown) => {
        const date = new Date(reference);
        date.setUTCMonth(date.getUTCMonth() + Number(offset));
        return date.toISOString().slice(0, 10);
      };
      start = startOfLocalDay(month(spec.startMonthOffset), timeZone);
      end = spec.endAtReferenceInstant === true ? Date.parse(clock.anchorDateTimeIso) : startOfLocalDay(month(endMonthOffset), timeZone);
    } else {
      if (spec.alignment !== undefined && spec.alignment !== "calendar_day") throw new Error("Unknown temporal alignment");
      if (spec.endAtReferenceInstant !== undefined && typeof spec.endAtReferenceInstant !== "boolean") throw new Error("endAtReferenceInstant must be boolean");
      if (spec.endAtReferenceInstant === true && spec.endDayOffset !== undefined) throw new Error("Use either endAtReferenceInstant or endDayOffset, not both");
      const endDayOffset = spec.periodShape === "single" ? Number(spec.startDayOffset) + 1 : spec.endDayOffset;
      const offsets = [spec.startDayOffset, ...(spec.endAtReferenceInstant === true ? [] : [endDayOffset])];
      if (!offsets.every((offset) => Number.isSafeInteger(offset) && Math.abs(offset as number) <= 366_000)) throw new Error("Relative calendar ranges require integer startDayOffset/endDayOffset from the runtime's local day");
      const reference = Date.parse(`${localDateAt(Date.parse(clock.anchorDateTimeIso), timeZone)}T00:00:00Z`);
      const day = (offset: unknown) => new Date(reference + Number(offset) * 86_400_000).toISOString().slice(0, 10);
      start = startOfLocalDay(day(spec.startDayOffset), timeZone);
      end = spec.endAtReferenceInstant === true ? Date.parse(clock.anchorDateTimeIso) : startOfLocalDay(day(endDayOffset), timeZone);
    }
    if (spec.startInclusive !== undefined || spec.endExclusive !== undefined) throw new Error("Relative scopes use offsets, not model-invented absolute dates");
  } else if (spec.basis === "user_explicit") {
    start = parseOffsetTimestamp(spec.startInclusive); end = parseOffsetTimestamp(spec.endExclusive);
  } else throw new Error("temporalScope.basis must be runtime_clock or user_explicit");
  if (start >= end) throw new Error("temporalScope must have startInclusive before endExclusive");
  return { expression, basis: spec.basis, timeZone,
    ...(spec.basis === "runtime_clock" ? { anchorDateTimeIso: clock.anchorDateTimeIso } : {}),
    ...(spec.basis === "runtime_clock" && spec.alignment !== undefined ? { alignment: spec.alignment as ResolvedTemporalScope["alignment"] } : {}),
    interpretationVersion: 1,
    provenance: { authority: "derived_interpretation", specification: structuredClone(spec) },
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
export const TEMPORAL_SCOPE_SPEC_SCHEMA = {
          type: "object", additionalProperties: false,
          description: "A revisable interpretation of the quoted time requirement, never user confirmation. Distinguish one calendar period from a continuous range: use periodShape=single and only its start offset for one period; Runtime derives the exclusive end. For a range use matching start and end offsets or endAtReferenceInstant=true. Calendar year/quarter offsets are relative to the Runtime clock. rolling_year is the prior local calendar anniversary through now and takes no offsets. Use runtime_clock with calendar_month for natural-month scopes, calendar_day for day scopes, or elapsed_seconds for elapsed durations. Never approximate calendar months with fixed day counts. Use user_explicit and RFC3339 bounds for explicitly dated intervals. Omit for recurring conditions or requests with distinct time roles that cannot share one continuous interval; preserve those roles in effectiveGoal and userConstraints.",
          required: ["expression", "basis"],
          properties: {
            expression: { type: "string", minLength: 1, maxLength: 240, description: "Verbatim contiguous quote from the user's time requirement, preserving spaces and punctuation. Do not paraphrase or append derived dates or interpretation." },
            basis: { type: "string", enum: ["runtime_clock", "user_explicit"] },
            alignment: { type: "string", enum: ["calendar_day", "calendar_month", "calendar_quarter", "calendar_year", "rolling_year", "elapsed_seconds"] },
            periodShape: { type: "string", enum: ["single", "range"], description: "For one calendar day, month, quarter or year use single and only the corresponding start offset; Runtime derives the next boundary. For a continuous range use range and provide its exclusive end or through-now flag. This is a revisable interpretation of the user's quote, not user confirmation." },
            timeZone: { type: "string", maxLength: 100 },
            startPeriodOffset: { type: "integer", minimum: -1000, maximum: 1000, description: "For calendar_year or calendar_quarter, inclusive start relative to current period: 0=current, -1=previous. Use calendar_year for this year; never calculate month offsets for years." },
            endPeriodOffset: { type: "integer", minimum: -1000, maximum: 1000, description: "Exclusive calendar_year/quarter start: 0=current start, 1=next start. Omit when through now." },
            startDayOffset: { type: "integer", minimum: -366000, maximum: 366000, description: "Inclusive local-day start relative to today: 0=today, -1=yesterday. An N-day calendar window including today starts at -(N-1)." },
            endDayOffset: { type: "integer", minimum: -366000, maximum: 366000, description: "Exclusive local-day boundary: 0=START of today (excludes today), +1=START of tomorrow (includes today). Omit when endAtReferenceInstant=true." },
            startMonthOffset: { type: "integer", minimum: -12000, maximum: 12000, description: "For calendar_month: inclusive local month start relative to the reference month (0=current month). N month buckets including the current month start at -(N-1); N completed months start at -N and end at endMonthOffset=0. Choose according to the user's scope, never a downstream stage's preference." },
            endMonthOffset: { type: "integer", minimum: -12000, maximum: 12000, description: "For calendar_month: exclusive local month start, 0=START of current month, 1=START of next month. Omit when endAtReferenceInstant=true." },
            endAtReferenceInstant: { type: "boolean", description: "For a calendar-day, calendar-month, calendar-year or calendar-quarter interval the user asks to carry through now, use true and omit the matching end offset. Runtime ends at the immutable Run reference instant, preserving the partial current period." },
            startSecondOffset: { type: "integer" }, endSecondOffset: { type: "integer" },
            startInclusive: { type: "string" }, endExclusive: { type: "string" },
          },
        } as const;
