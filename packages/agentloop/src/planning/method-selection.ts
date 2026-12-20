import { z } from "zod";
import type { ModelToolDefinition } from "../runtime/contracts.ts";

const skillSelectionIds = (minimum: 0 | 1) => z.array(z.string().trim().min(1).max(128)).min(minimum).max(20)
  .refine(ids => new Set(ids).size === ids.length, "Select each Skill once");
export const selectionSchema = z.strictObject({
  skillIds: skillSelectionIds(0).default([]).describe("IDs from skills for specialized workflows. Use [] when direct tools suffice."),
  capabilityIds: z.array(z.string().trim().min(1)).refine(ids => new Set(ids).size === ids.length).default([])
    .describe("IDs from capabilities needed to perform the task or obtain evidence, even when the user names no provider. Use [] if none are needed."),
});
const selectMethods: ModelToolDefinition = {
  name: "select_methods",
  description: "Select only additional workflows and capabilities. Use {} when baseOperations, available inputs and required bindings suffice.",
  inputSchema: z.toJSONSchema(selectionSchema, { target: "draft-7" }),
};

export type MethodSelection = z.output<typeof selectionSchema>;

export function selectionTool(ids: MethodSelection): ModelToolDefinition {
  const schema = structuredClone(selectMethods.inputSchema) as Record<string, any>;
  for (const key of ["skillIds", "capabilityIds"] as const) {
    if (ids[key].length) schema.properties[key].items.enum = ids[key];
    else schema.properties[key].maxItems = 0;
  }
  return { ...selectMethods, inputSchema: schema };
}

/** Revalidate both first-turn and standalone selections against the live projection. */
export function checkMethods(value: unknown, ids: MethodSelection, retained: { [K in keyof MethodSelection]: Set<string> }) {
  const choice = selectionSchema.safeParse(value);
  if (!choice.success) return choice.error.issues.map(issue => issue.path.join(".") + ": " + issue.message);
  const errors: string[] = [];
  for (const key of ["skillIds", "capabilityIds"] as const) for (const [index, id] of choice.data[key].entries()) {
    if (!ids[key].includes(id)) errors.push(key + "[" + index + "] outside current candidates: " + id);
    else retained[key].add(id);
  }
  return errors;
}
