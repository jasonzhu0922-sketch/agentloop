export const uploadCoverageDefinitions = {
  all_text: "Understand or analyze the entire textual content. Using every byte or page of a file does not require reading its extracted prose.",
  all_tables: "Extract all tables without computing statistics.",
  aggregate: "Compute a statistic over the full set of records.",
  grouped_aggregate: "Compute statistics by group across the full set of records.",
} as const;
export const coverageKinds = Object.keys(uploadCoverageDefinitions) as (keyof typeof uploadCoverageDefinitions)[];

export const operationScopes = {
  type: "array", maxItems: coverageKinds.length, uniqueItems: true,
  description: "Content-coverage obligations necessary for the requested answer, grounded in the user instruction. Input selection already identifies the complete files to use; it does not create a content-reading obligation. Omit when only the files themselves are operated on or no whole-content interpretation is needed. Execution chooses its own reading method.",
  items: { type: "object", additionalProperties: false, required: ["kind", "quote"],
    properties: {
      kind: { type: "string", oneOf: coverageKinds.map(kind => ({ enum: [kind], description: uploadCoverageDefinitions[kind] })) },
      quote: { type: "string", minLength: 1, maxLength: 256, description: "Exact user clause requiring this operation on this upload." },
    } },
};
