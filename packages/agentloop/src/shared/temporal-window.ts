export const elapsedScopeOffsetLimit = 31_622_400_000;
export const temporalWindowUnitLimits = { second: elapsedScopeOffsetLimit, minute: elapsedScopeOffsetLimit / 60, hour: elapsedScopeOffsetLimit / 3600, day: 366000, week: 52000, month: 12000, quarter: 4000, year: 1000 } as const;

const temporalWindowFields = {
  kind: { enum: ["rolling", "calendar"], description: "rolling counts backward from the selected end; calendar selects whole named calendar periods." },
  unit: { enum: Object.keys(temporalWindowUnitLimits) },
  count: { type: "integer", minimum: 1, maximum: elapsedScopeOffsetLimit, description: "Number of selected units; Runtime performs calendar arithmetic and validates range limits." },
  end: { enum: ["instant", "day_start", "day_end", "period_end"], description: "For rolling business dates choose day_end to include today or day_start to exclude today. instant counts back from the precise clock time. period_end ends a named calendar period." },
  offset: { type: "integer", minimum: -1000, maximum: 1000, description: "Calendar only: offset selects the last included period (0=current, -1=previous, +1=next); count extends backward from it. The next three full days after today use unit=day, offset=3, count=3, end=period_end. Omit offset for rolling." },
} as const;
export const TEMPORAL_WINDOW_SCHEMA = {
  type: "object", additionalProperties: false, required: ["kind", "unit", "count", "end"],
  properties: temporalWindowFields,
  oneOf: [
    { type: "object", additionalProperties: false, required: ["kind", "unit", "count", "end"],
      properties: { kind: { const: "rolling" }, unit: {}, count: {}, end: { enum: ["instant", "day_start"] } } },
    { type: "object", additionalProperties: false, required: ["kind", "unit", "count", "end"],
      properties: { kind: { const: "rolling" }, unit: { enum: ["day", "week", "month", "quarter", "year"] }, count: {}, end: { const: "day_end" } } },
    { type: "object", additionalProperties: false, required: ["kind", "unit", "count", "end", "offset"],
      properties: { kind: { const: "calendar" }, unit: { enum: ["day", "month", "quarter", "year"] }, count: {}, offset: {}, end: { const: "period_end" } } },
    { type: "object", additionalProperties: false, required: ["kind", "unit", "count", "end", "offset"],
      properties: { kind: { const: "calendar" }, unit: { enum: ["day", "month", "quarter", "year"] }, count: {}, offset: { const: 0 }, end: { const: "instant" } } },
  ],
} as const;
