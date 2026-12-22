import { fieldEditsSchema } from "./plan-diagnostics.ts";

export const PLAN_FIELD_CORRECTION_TOOL = {
  name: "submit_plan_field_correction",
  description: "Correct only diagnosed JSON pointers in the rejected versioned draft. Provide value to replace that field, or remove=true to delete an optional field or a collection member explicitly marked removable. Array indices refer to the original candidate. Every other decision is retained exactly; the merged candidate is compiled and admitted again.",
  inputSchema: { type: "object", additionalProperties: false, required: ["expectedRevision", "edits"], properties: {
    expectedRevision: { type: "integer", minimum: 1 },
    edits: fieldEditsSchema,
  } },
} as const;
