import { TEMPORAL_WINDOW_SCHEMA } from "../shared/temporal-window.ts";

const intervalFields = {
  window: TEMPORAL_WINDOW_SCHEMA,
  period: { type: "string", minLength: 1, maxLength: 40, description: "One fixed civil unit, for example 2026, 2026-10, 2026-10-15, 2026-Q4 or 2026-H2. Runtime derives both local boundaries." },
  startInclusive: { type: "string", description: "For a fixed range, inclusive RFC3339 timestamp with UTC offset. Supply with endExclusive." },
  endExclusive: { type: "string", description: "For a fixed range, exclusive RFC3339 timestamp with UTC offset. Supply with startInclusive." },
  timeZone: { type: "string", description: "IANA zone selected for this condition. Omit to use the frozen Run time zone." },
} as const;
const requirementFields = {
  kind: { enum: ["interval", "recurring", "business_calendar"], description: "interval for a known period, recurring for a repeating condition, business_calendar only for one named accounting or operational period fixed by an authoritative calendar available for lookup. Never delegate a user choice to a lookup." },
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
export function resolverTimeSchema(calendarLookup: boolean) {
  return {
    type: "array", maxItems: 8,
    description: "Only new or changed time constraints governing the work or data. Omit for an unspecified optional date, no filtering, dates to reproduce as content, or an inherited period. A required user choice belongs in the clarification control.",
    items: { type: "object", additionalProperties: false, required: ["kind", "expression"],
      properties: { ...requirementFields, ...intervalFields, kind: calendarLookup ? requirementFields.kind : {
        enum: ["interval", "recurring"], description: "interval for a known period, recurring for a repeating condition.",
      } },
      oneOf: [intervalVariant("window"), intervalVariant("period"), intervalVariant("startInclusive", "endExclusive"),
        { type: "object", additionalProperties: false, required: ["kind", "expression"],
          properties: { kind: { const: "recurring" }, expression: {}, role: {}, targetIds: {} } },
        ...(calendarLookup ? [{ type: "object", additionalProperties: false, required: ["kind", "expression"],
          properties: { kind: { const: "business_calendar" }, expression: {}, targetIds: {} } }] : [])],
    },
  } as const;
}

export const RESOLVER_TIME_REQUIREMENTS_SCHEMA = resolverTimeSchema(false);
