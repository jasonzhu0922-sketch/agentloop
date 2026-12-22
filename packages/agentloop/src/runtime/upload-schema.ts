const coverage = {
  all_text: "Read the entire textual content.",
  all_tables: "Extract all tables without computing statistics.",
  aggregate: "Compute a statistic over the full set of records.",
  grouped_aggregate: "Compute statistics by group across the full set of records.",
} as const;
export const coverageKinds = Object.keys(coverage) as (keyof typeof coverage)[];

export const operationScopes = {
  type: "array", maxItems: coverageKinds.length, uniqueItems: true,
  description: "Whole-content operations required by the user. Omit for local lookups, samples or operations on the file itself.",
  items: { type: "object", additionalProperties: false, required: ["kind", "quote"],
    properties: {
      kind: { type: "string", oneOf: coverageKinds.map(kind => ({ enum: [kind], description: coverage[kind] })) },
      quote: { type: "string", minLength: 1, maxLength: 256, description: "Exact clause from the current request or accepted answer requiring this operation." },
    } },
};
