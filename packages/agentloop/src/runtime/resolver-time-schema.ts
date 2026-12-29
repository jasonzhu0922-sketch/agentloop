import { TEMPORAL_WINDOW_SCHEMA } from "../shared/temporal-window.ts";

const intervalFields = {
  window: TEMPORAL_WINDOW_SCHEMA,
  period: { type: "string", minLength: 1, maxLength: 40, description: "Select an offered fixed civil period extracted by Runtime from user authority. Runtime derives both boundaries. Relative periods belong in window, without calculated dates." },
  startInclusive: { type: "string", description: "Only for an explicit fixed range from user authority. Inclusive RFC3339 timestamp with UTC offset, paired with endExclusive." },
  endExclusive: { type: "string", description: "Exclusive RFC3339 end of that fixed range. Never calculate relative dates." },
  timeZone: { type: "string", description: "IANA zone selected for this condition. Omit to use the frozen Run time zone." },
} as const;
const requirementFields = {
  kind: { enum: ["interval", "recurring", "business_calendar"], description: "interval for a known period, recurring for a repeating condition, business_calendar only for one named accounting or operational period fixed by an authoritative calendar available for lookup. Never delegate a user choice to a lookup." },
  expression: { type: "string", minLength: 1, maxLength: 240, description: "Describe the selected condition. Paraphrasing is allowed. Selecting a dated file does not request filtering its contents." },
  role: { type: "string", minLength: 1, maxLength: 240, description: "Object or event constrained by this period when distinct roles exist. Use one entry per role, even for equal periods." },
  outputIndexes: { type: "array", minItems: 1, maxItems: 8, uniqueItems: true, items: { type: "integer", minimum: 0, maximum: 7 }, description: "Only when the condition applies to a subset of multiple taskIntent.fileRequests, select their zero-based positions. Omit for the whole task, including tasks without file outputs. Runtime binds target identities." },
} as const;
type IntervalKeys = keyof typeof intervalFields;
const intervalVariant = (...keys: (Exclude<IntervalKeys, "timeZone">)[]) => ({
  type: "object", additionalProperties: false, required: ["kind", "expression", ...keys],
  properties: { kind: { const: "interval" }, expression: {}, role: {}, outputIndexes: {}, timeZone: {},
    ...Object.fromEntries(keys.map(key => [key, {}])) },
});

/** Model input only. Adopted intervals and pending decisions retain their existing owners. */
export function resolverTimeSchema(calendarLookup: boolean, fixedPeriods?: readonly string[]) {
  const { period, startInclusive, endExclusive, ...relativeFields } = intervalFields;
  const fields = fixedPeriods === undefined ? intervalFields : { ...relativeFields,
    ...(fixedPeriods.length ? { period: { ...period, enum: [...fixedPeriods] }, startInclusive, endExclusive } : {}) };
  return {
    type: "array", maxItems: 8,
    description: "Record every new or changed time constraint governing the work or data, separately by role. Use window for relative time. Omit for an unspecified optional date, no filtering, dates to reproduce as content, or an inherited period. A required user choice belongs in the clarification control.",
    items: { type: "object", additionalProperties: false, required: ["kind", "expression"],
      properties: { ...requirementFields, ...fields, kind: calendarLookup ? requirementFields.kind : {
        enum: ["interval", "recurring"], description: "interval for a known period, recurring for a repeating condition.",
      } },
      oneOf: [intervalVariant("window"), ...(fixedPeriods?.length === 0 ? [] : [intervalVariant("period"), intervalVariant("startInclusive", "endExclusive")]),
        { type: "object", additionalProperties: false, required: ["kind", "expression"],
          properties: { kind: { const: "recurring" }, expression: {}, role: {}, outputIndexes: {} } },
        ...(calendarLookup ? [{ type: "object", additionalProperties: false, required: ["kind", "expression"],
          properties: { kind: { const: "business_calendar" }, expression: {}, outputIndexes: {} } }] : [])],
    },
  } as const;
}

export const RESOLVER_TIME_REQUIREMENTS_SCHEMA = resolverTimeSchema(false);
