import { CATALOG_NEEDS_SCHEMA } from "./catalog-needs.ts";
import { RESOLVER_CONSTRAINTS_SCHEMA } from "./resolver-constraints.ts";
import type { ModelToolDefinition } from "../shared/model-tool-definition.ts";
import { RESOLVER_METHODS_SCHEMA } from "./method-references.ts";
import { inventory, RESOLVER_TASK_INTENT_SCHEMA } from "./resolver-delivery-schema.ts";
import { resolverTimeSchema } from "./resolver-time-schema.ts";
import { CONVERSATION_MEMORY_ACTION_SCHEMA, CONVERSATION_MEMORY_INTENTS_SCHEMA } from "./conversation-memory-intent.ts";
import { operationScopes } from "./upload-schema.ts";

export const CONVERSATION_TURN_TOOL_NAME = "resolve_conversation_turn";
export const ORIGINAL_INPUT_SCHEMA_TITLE = "Original input";

export const turnRelations = {
  refine_prior: "Retain applicable prior requirements while changing scope, method or delivery. A wider query may retain the period without using any old data.",
  continue_prior: "Resume the same work without changing its requirements. For a goal with resumeClauses, use its original input as user instructions and its clause IDs to add applicable constraints.",
  correct_prior: "Replace the user's corrected details and retain the unaffected requirements.",
  challenge_prior: "Recheck a disputed earlier result.",
  new_goal: "Independent of all previous requests. No earlier subject, period or other constraint applies.",
} as const;

export interface ResolverCandidateIds {
  readonly goals: ReadonlySet<string>;
  readonly files: ReadonlySet<string>;
  readonly results: ReadonlySet<string>;
  readonly workspace: ReadonlySet<string>;
}

export interface ResolverInputChoice {
  readonly id: string;
  readonly quote?: string;
  readonly scopes?: readonly { kind: typeof import("./upload-schema.ts").coverageKinds[number]; quote: string }[];
  readonly outputIndexes?: readonly number[];
}

/** A single catalog drives both the bounded control and the identity lookup. */
export function resolverControl({ choices, visibleDirectoryIds, uploads, currentUploadIds, conditionalDelivery = false, calendarLookup = false, fixedPeriods }: {
  readonly conditionalDelivery?: boolean;
  readonly calendarLookup?: boolean;
  readonly fixedPeriods?: readonly string[];
  readonly choices: ResolverCandidateIds;
  readonly visibleDirectoryIds: readonly string[];
  readonly uploads: readonly string[];
  readonly currentUploadIds: readonly string[];
}): ModelToolDefinition {
  const schema = RESOLVER_TASK_INTENT_SCHEMA;
  const { fileRequests } = schema.properties;
  const { items } = fileRequests;
  const taskIntent = !conditionalDelivery ? schema : { ...schema, properties: { ...schema.properties,
    fileRequests: { ...fileRequests, items: { ...items, required: [...items.required, "ifMatches"],
      properties: { ...items.properties, ifMatches: inventory.items.properties.ifMatches } } } } };
  const files = [...choices.files, ...choices.workspace, ...visibleDirectoryIds];
  const ids = [...uploads, ...files, ...choices.results];
  const current = new Set(currentUploadIds);
  const earlier = uploads.filter(id => !current.has(id));
  const reference = { quote: { type: "string", minLength: 1, maxLength: 500,
    description: "Exact words in the current request or accepted answer referring to this prior input. Required when combining products with uploads or overriding current attachments." } };
  const selection = (values: string[], options: Record<string, unknown>, original = true) => ({
    title: original ? ORIGINAL_INPUT_SCHEMA_TITLE : "Result text",
    type: "object", required: ["id"], additionalProperties: false,
    properties: { id: { type: "string", enum: values }, ...options },
  });
  const originalMapping = files.length + uploads.length > 1 ? { outputIndexes: {
    type: "array", minItems: 1, uniqueItems: true, items: { type: "integer", minimum: 0, maximum: inventory.maxItems - 1 },
    description: "For multiple originals, select the zero-based positions in taskIntent.fileRequests produced by modifying or transforming this input. For a combined output, select its position on every combined original. Omit on contextual inputs and when one original uniquely determines the mapping. Runtime binds the formal output identities.",
  } } : {};
  return {
    name: CONVERSATION_TURN_TOOL_NAME,
    description: "Resolve the effective user request and select only the materials it uses.",
    inputSchema: {
      type: "object", additionalProperties: false,
      required: [...(choices.goals.size ? ["relation"] : []), "effectiveGoal", "taskIntent",
        ...(ids.length ? ["inputs"] : [])],
      ...(choices.goals.size > 1 && { dependentSchemas: {
        targetGoalCandidateId: { properties: { relation: { enum: Object.keys(turnRelations).filter(key => key !== "new_goal") } } },
      } }),
      properties: {
        ...(choices.goals.size > 1 ? { targetGoalCandidateId: { type: "string", enum: [...choices.goals],
          description: "For inherited requirements only, when the producer is different or not unique." } } : {}),
        inputs: { type: "array", maxItems: ids.length, uniqueItems: true,
          description: "Select each source once. [] for no materials, including goal-only inheritance. Replies supply their own text, never file bytes." +
            (choices.files.size ? " Resuming a failed goal does not require its drafts. Select a process_file only for content needed in this request or a requested revision. Registration alone does not verify it." : ""),
          items: ids.length ? { oneOf: [
            ...(current.size ? [selection([...current], { scopes: operationScopes, ...originalMapping })] : []),
            ...(earlier.length ? [selection(earlier, { scopes: operationScopes, ...originalMapping, ...(current.size && reference) })] : []),
            ...(files.length ? [selection(files, { ...originalMapping, ...(uploads.length && reference) })] : []),
            ...(choices.results.size ? [selection([...choices.results], uploads.length ? reference : {}, false)] : []),
          ] } : {} },
        relation: choices.goals.size ? {
          type: "string", description: "Choose which user context applies, independently of what evidence will be acquired.",
          oneOf: Object.entries(turnRelations).map(([value, description]) => ({ type: "string", enum: [value], description })),
        } : { type: "string", enum: ["new_goal"] },
        requiredCapabilityReferences: RESOLVER_METHODS_SCHEMA,
        mode: { type: "string", enum: ["reply", "execute"],
          description: "Choose execute for additional actions or workflows. File delivery, mandated Skills and computations already imply execution. Defaults to reply." },
        effectiveGoal: { type: "string", minLength: 1, maxLength: 2_000, description: "State the current business outcome, subject and scope grounded in user messages and accepted choices. Replace only the corrected part. Declare the delivery inventory and its formats in taskIntent. Do not propose optional outputs in the goal. Do not expand complete/full/all into every scenario or output listed by an available Skill or Tool; leave scenario-specific package contents to its workflow. Do not add methodology, source metadata, audit or comparison requirements inferred from professional practice." },
        requirements: {
          type: "array", maxItems: 16,
          description: "Separate requirements only when not already covered by the goal and outputs. Inferences are advisory.",
          items: {
            type: "object", additionalProperties: false, required: ["id", "kind", "statement", "basis"],
            properties: {
              id: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" },
              kind: { type: "string", enum: ["scope", "acceptance"] },
              statement: { type: "string", minLength: 1, maxLength: 500 },
              basis: { type: "string", enum: ["explicit", "inferred"], description: "Only explicit user messages or accepted choices may create blocking requirements; inferred professional advice is informational." },
            },
          },
        },
        taskIntent,
        catalogNeeds: { ...CATALOG_NEEDS_SCHEMA, description: "Select descriptive catalogs only when needed for the effective answer. Omit when no catalog evidence is needed, including ordinary replies and business-source reads alone. Tool availability alone does not require a catalog; invocation authority is independent." },
        evidenceStrategy: { type: "string", enum: ["none", "lookup_lite", "source_grounded", "strict_user_source"],
          description: "Additional observation beyond the selected materials. Omit when supplied facts suffice. Explicit source restrictions remain binding." },
        userConstraints: RESOLVER_CONSTRAINTS_SCHEMA,
        memoryAction: CONVERSATION_MEMORY_ACTION_SCHEMA,
        memoryIntents: CONVERSATION_MEMORY_INTENTS_SCHEMA,
        scopeChanges: { type: "array", description: "Changes to the underlying data, definitions or time scope only. Changes to output format, presentation or packaging belong in taskIntent. Describe new time conditions in timeRequirements.", maxItems: 4, items: {
          oneOf: [
            { type: "object", additionalProperties: false, required: ["dimension"], properties: {
              dimension: { const: "temporal" },
              removedRoles: { type: "array", maxItems: 8, uniqueItems: true, items: { type: "string" }, description: "Name prior time roles explicitly cancelled by this correction. Unchanged roles retain their conditions." },
            } },
            { type: "object", additionalProperties: false, required: ["dimension", "sourceQuote"], properties: {
              dimension: { enum: ["subject", "definition", "refresh"] }, sourceQuote: { type: "string", minLength: 1, maxLength: 500 },
            } },
          ],
        } },
        timeRequirements: resolverTimeSchema(calendarLookup, fixedPeriods),
      },
    },
  };
}
