import { z } from "zod";
import { badRequest } from "../shared/errors.ts";

/** Host-authored scoped context, not user authority, Result evidence or a tool grant.
 * Domains retain responsibility for enforcing execution constraints in their tools. */
const contextSchema = z.strictObject({
  schema: z.literal("agentloop.hostExecutionContext/v1"),
  namespace: z.string().min(1).max(128), key: z.string().min(1).max(128), revision: z.string().min(1).max(128),
  kind: z.enum(["execution_constraint", "advisory_reference"]),
  targetIds: z.array(z.string().min(1).max(128)).min(1).max(100),
  content: z.record(z.string(), z.json()),
});
export type HostExecutionContext = z.infer<typeof contextSchema>;

export function parseHostExecutionContexts(value: unknown): readonly HostExecutionContext[] {
  const parsed = z.array(contextSchema).max(100).safeParse(value);
  if (!parsed.success) throw badRequest("Invalid host execution context", { issues: parsed.error.issues });
  const keys = parsed.data.map(item => `${item.namespace}/${item.key}`);
  if (new Set(keys).size !== keys.length || parsed.data.some(item => new Set(item.targetIds).size !== item.targetIds.length)
    || Buffer.byteLength(JSON.stringify(parsed.data)) > 128 * 1024) throw badRequest("Duplicate or oversized host execution context");
  return parsed.data;
}
