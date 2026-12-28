export const elapsedScopeOffsetLimit = 31_622_400_000;
export const temporalWindowUnitLimits = { second: elapsedScopeOffsetLimit, minute: elapsedScopeOffsetLimit / 60, hour: elapsedScopeOffsetLimit / 3600, day: 366000, week: 52000, month: 12000, quarter: 4000, year: 1000 } as const;

const temporalWindowFields = {
  kind: { enum: ["calendar", "duration"], description: "calendar selects local natural periods; duration selects a continuous amount of time from an anchor." },
  unit: { enum: Object.keys(temporalWindowUnitLimits) },
  count: { type: "integer", minimum: 1, maximum: elapsedScopeOffsetLimit, description: "Quantity stated by the user. Omit for one unit. Runtime computes offsets and dates." },
  relation: { enum: ["past", "current", "future"], description: "Direction of natural calendar periods relative to the current local period." },
  includeCurrent: { type: "boolean", description: "For past/future calendar periods, true includes the current local period in the selected count. Omit to select periods strictly before/after the current period." },
  through: { enum: ["now", "period_end"], description: "For the current natural period, select a partial period through now or the whole period." },
  direction: { enum: ["past", "future"], description: "Whether the duration extends backward or forward from its anchor." },
  anchor: { enum: ["now", "today_start", "today_end"], description: "Duration anchor. Omit for now; today_start/today_end select local civil boundaries. today_end requires day or a larger unit." },
} as const;
const calendarUnits = ["day", "month", "quarter", "year"] as const;

/** One model definition shared by Resolver and execution-time interpretation.
 * Numeric offsets and encoded boundaries belong only to the Runtime compiler. */
export const TEMPORAL_WINDOW_SCHEMA = {
  type: "object", additionalProperties: false, required: ["kind", "unit"],
  properties: temporalWindowFields,
  oneOf: [
    { type: "object", additionalProperties: false, required: ["kind", "unit", "relation"],
      properties: { kind: { const: "calendar" }, unit: { enum: calendarUnits }, relation: { enum: ["past", "future"] }, count: {}, includeCurrent: {} } },
    { type: "object", additionalProperties: false, required: ["kind", "unit", "relation", "through"],
      properties: { kind: { const: "calendar" }, unit: { enum: calendarUnits }, relation: { const: "current" }, through: {} } },
    { type: "object", additionalProperties: false, required: ["kind", "unit", "direction"],
      properties: { kind: { const: "duration" }, unit: {}, count: {}, direction: {}, anchor: { enum: ["now", "today_start"] } } },
    { type: "object", additionalProperties: false, required: ["kind", "unit", "direction", "anchor"],
      properties: { kind: { const: "duration" }, unit: { enum: ["day", "week", "month", "quarter", "year"] }, count: {}, direction: {}, anchor: { const: "today_end" } } },
  ],
} as const;
