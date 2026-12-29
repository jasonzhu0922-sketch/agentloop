import { z } from "zod";

export const elapsedScopeOffsetLimit = 31_622_400_000;
export const temporalWindowUnitLimits = { second: elapsedScopeOffsetLimit, minute: elapsedScopeOffsetLimit / 60, hour: elapsedScopeOffsetLimit / 3600, day: 366000, week: 52000, month: 12000, quarter: 4000, year: 1000 } as const;

const calendarUnits = ["day", "week", "month", "quarter", "year"];
const temporalWindowFields = {
  kind: { enum: ["calendar", "duration"], description: "calendar selects local natural periods (weeks start Monday). duration selects a continuous amount from an anchor, using elapsed hours or local calendar anniversaries." },
  unit: { enum: Object.keys(temporalWindowUnitLimits) },
  count: { type: "integer" as const, minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Quantity stated by the user. Omit for one unit. Runtime computes offsets and dates." },
  relation: { enum: ["past", "current", "future"], description: "past counts backward, future forward, including when includeCurrent is true. current selects one period. Ending at now already implies backward counting, so relation can be omitted." },
  includeCurrent: { type: "boolean" as const, description: "For past/future, count the current period as one when true. Omission excludes it unless through=now." },
  through: { enum: ["now", "period_end"], description: "now ends at the exact Run instant and includes the current period (past or current only). period_end includes the entire last period. Required for current, otherwise defaults to period_end." },
  direction: { enum: ["past", "future"], description: "Direction of a duration from its anchor." },
  anchor: { enum: ["now", "today_start", "today_end"], description: "Duration anchor. Omit for now; today_start/today_end select local civil boundaries. today_end requires day or a larger unit." },
};

const calendar = { kind: { const: "calendar" }, unit: { enum: calendarUnits } };
const duration = { kind: { const: "duration" }, unit: {}, count: {}, direction: {} };
const form = (required: string[], properties: Record<string, { const?: string | number | boolean; enum?: string[] }>) => ({
  type: "object" as const, additionalProperties: false, required: ["kind", "unit", ...required], properties,
});

/** Numeric offsets and encoded boundaries belong only to the Runtime compiler. */
export const TEMPORAL_WINDOW_SCHEMA = {
  type: "object" as const, additionalProperties: false, required: ["kind", "unit"],
  properties: temporalWindowFields,
  oneOf: [
    form(["relation"], { ...calendar, relation: { enum: ["past", "future"] }, count: {}, includeCurrent: {}, through: { const: "period_end" } }),
    form(["through"], { ...calendar, relation: { enum: ["past", "current"] }, count: {}, includeCurrent: { const: true }, through: { const: "now" } }),
    form(["relation", "through"], { ...calendar, relation: { const: "current" }, through: { const: "period_end" }, count: { const: 1 }, includeCurrent: { const: true } }),
    form(["direction"], { ...duration, anchor: { enum: ["now", "today_start"] } }),
    form(["direction", "anchor"], { ...duration, unit: { enum: calendarUnits }, anchor: { const: "today_end" } }),
  ],
};

// Compile the wire contract once. Diagnostics explain rejected combinations;
// they never admit a shape the contract excluded.
const { oneOf, ...fields } = TEMPORAL_WINDOW_SCHEMA;
const base = z.fromJSONSchema(fields);
const variants = oneOf.map(shape => z.fromJSONSchema(shape));
export function temporalWindowIssues(value: unknown): { key?: string; expected: string; conflict?: boolean; unknown?: boolean }[] {
  const parsed = base.safeParse(value);
  if (!parsed.success) return parsed.error.issues.flatMap(issue => issue.code === "unrecognized_keys"
    ? issue.keys.map(key => ({ key, expected: "Remove the unknown window field.", unknown: true }))
    : [{ key: issue.path[0]?.toString(), expected: issue.message }]);
  if (variants.some(schema => schema.safeParse(value).success)) return [];
  const w = value as Record<string, unknown>;
  const problems = (keys: string[], expected: string, conflict = false) => keys.map(key => ({ key, expected, conflict }));
  // Switching family changes mutually exclusive operands. Keep the role and targets.
  if (w.kind === "calendar" ? w.direction !== undefined || w.anchor !== undefined || !calendarUnits.includes(String(w.unit))
    : w.relation !== undefined || w.includeCurrent !== undefined || w.through !== undefined)
    return [{ expected: "Choose a natural calendar period with relation or a duration with direction and anchor. Preserve the requested quantity and boundaries.", conflict: true }];
  if (w.kind === "calendar") {
    if (!w.relation && w.through !== "now") return problems(["relation"], "Choose past, current or future for this calendar window.");
    if (w.relation === "current" && !w.through) return problems(["through"], "Choose now or period_end for the current period.");
    if (w.relation === "current" && w.through === "period_end" && (Number(w.count) > 1 || w.includeCurrent === false))
      return problems(["relation", ...(w.includeCurrent === undefined ? ["includeCurrent"] : [])],
        "A single current period cannot express this count or exclusion. Choose past or future and preserve the quantity and cutoff.", true);
    if (w.through === "now" && (w.relation === "future" || w.includeCurrent === false))
      return problems(["through", ...(w.relation === "future" ? ["relation"] : []), ...(w.includeCurrent === false ? ["includeCurrent"] : [])],
        "Ending now requires a past or current window including the current period. Resolve the conflicting direction, inclusion or cutoff.", true);
  } else {
    if (!w.direction) return problems(["direction"], "Choose past or future from the duration anchor.");
    if (w.anchor === "today_end" && !calendarUnits.some(unit => unit === w.unit))
      return problems(["anchor", "unit"], "today_end requires day or a larger unit.", true);
  }
  return [{ expected: "Select one complete calendar or duration form." }];
}
