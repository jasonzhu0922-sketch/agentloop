import { z } from "zod";
import { RUNTIME_CAPABILITY_SNAPSHOT_SCOPES } from "./capability-snapshot.ts";

/** Resolver-owned input needs, independent of delivery mode and Tool grants.
 * Omission means this decision needs no descriptive catalog. */
export const catalogNeedsContract = z.strictObject({
  capabilities: z.enum(RUNTIME_CAPABILITY_SNAPSHOT_SCOPES)
    .describe("Capability metadata needed to answer the effective request: selected Run authorization, Runtime configuration/load state, or product availability. General help/capability questions use run_authorized; absence there says nothing about other scopes.")
    .optional(),
  skills: z.literal(true).describe("Include available Skill names and descriptions when they are needed as answer evidence. This does not select or invoke a workflow.").optional(),
});

export type CatalogNeeds = z.infer<typeof catalogNeedsContract>;
export const CATALOG_NEEDS_SCHEMA = z.toJSONSchema(catalogNeedsContract, { target: "draft-7" });
