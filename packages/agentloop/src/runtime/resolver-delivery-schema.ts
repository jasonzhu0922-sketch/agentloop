import { SKILL_AGENT_LOOP_ARTIFACT_KIND_VALUES } from "../shared/artifact-kinds.ts";

const maxOutputs = 8;

export const CONVERSATION_TASK_INTENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["schema", "operation", "requiresExecution", "deliverables"],
  properties: {
    schema: { type: "string", enum: ["agentloop.conversationTaskIntent/v1"] },
    operation: {
      type: "string",
      enum: ["answer", "lookup", "analysis", "create_artifact", "transform_artifact", "composite"],
      description: "The kind of work. Delivery obligations are declared independently in deliverables; answer, lookup and analysis may also produce requested files.",
    },
    requiresExecution: { type: "boolean" },
    deliverables: {
      type: "array",
      description: "Terminal user-requested outputs only. Never include scripts, temporary files, manifests, specs, or other implementation artifacts unless the user explicitly requested that item as a delivered output.",
      minItems: 1, maxItems: maxOutputs,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["targetId", "purpose", "expectedArtifactCount", "action", "surface"],
        properties: {
          targetId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" },
          purpose: { type: "string", minLength: 1, maxLength: 500,
            description: "The user-requested output at the user's granularity. For a named package without a user-enumerated inventory, name the package only; do not invent parenthetical contents or examples from capability metadata. Preserve explicitly requested additional outputs." },
          expectedArtifactCount: { type: "integer", minimum: 1, maximum: maxOutputs },
          action: { type: "string", enum: ["none", "create", "modify", "transform"] },
          kind: { type: "string", enum: SKILL_AGENT_LOOP_ARTIFACT_KIND_VALUES,
            description: "Semantic file family when explicitly requested or uniquely determined by an explicitly requested format. Omit when the requested file family and format are unspecified. Use none only for a conversational answer without a file." },
          format: { type: "string", minLength: 1, maxLength: 32,
            description: "User-required file encoding only, including inherited requirements. Omit for an unspecified encoding or a suggested default. Never add a preferred format to the goal, purpose or constraints." },
          ifMatches: { type: "boolean", description: "True only when a complete no-match calls for an inline finding instead of a file. False for explicit file, empty export, format, edit or unconditional delivery." },
          recommendedFormat: { type: "string", minLength: 1, maxLength: 32,
            description: "Optional application or model recommendation for a file without a user-required encoding. Never a condition of acceptance." },
          surface: { type: "string", enum: ["conversation", "workspace_artifact"],
            description: "Select workspace_artifact only for a user-requested file output or file modification. Analysis of an input attachment defaults to conversation, even when computation requires execute. For conversation put presentation in purpose, use action=none, kind=none and omit format." },
        },
      },
    },
  },
} as const;

export const contract = CONVERSATION_TASK_INTENT_SCHEMA.properties;
export const inventory = contract.deliverables;
export const fields = inventory.items.properties;
export const fileKinds = fields.kind.enum.filter(kind => kind !== "none");
const fileActions = fields.action.enum.filter(action => action !== "none");
export const resolverFileFields = {
  kind: { ...fields.kind, enum: fileKinds.filter(kind => kind !== "generic_file"), description: "Only an explicitly requested or retained output family. Omit when unspecified or determined by format. Do not infer it from inputs, methods or defaults." },
  format: { anyOf: [{ type: "string", minLength: 1, maxLength: fields.format.maxLength }, { type: "null" }],
    description: "Exact encoding requested by the user (including a retained requirement). Use null when no encoding is required." },
  purpose: { ...fields.purpose, description: "Identify the requested file at the user's granularity. This business purpose may be a paraphrase." },
  requestQuote: { type: "string", minLength: 1, maxLength: 1000,
    description: "Exact clause from the current user request or accepted user answer requesting or accepting this output. A resumed unexecuted request may use its original clause; other historical user messages are not current authority. Optional narrower source selection, especially to distinguish a user-required output encoding from an input encoding or a suggested default. The file inventory itself decides the requested outputs; do not repeat the user request merely to establish that a file exists. Include an encoding instruction here only when it applies to this output." },
  acceptedOfferQuote: { type: "string", minLength: 1, maxLength: 1000,
    description: "Only when the current user accepts a file offer in the selected prior goal: quote that offer from its formal Result. requestQuote must still quote the user's acceptance. This can retain the offered encoding." },
  expectedArtifactCount: { ...fields.expectedArtifactCount,
    description: "Count independent instances requested by the user. Omit for one. Workflow package members are determined by execution receipts." },
  action: { ...fields.action, enum: fileActions, description: "Use modify to edit an existing file and transform to convert or restructure one. Omit for new files." },
  targetId: { ...fields.targetId, description: "Omit unless a time condition identifies this member. Runtime binds input outputIndexes to the corresponding fileRequests positions." },
} as const;

/** Model decisions projected into the canonical inventory by Runtime. */
export const RESOLVER_TASK_INTENT_SCHEMA = {
  type: "object", additionalProperties: false,
  description: "Decide delivery from user instructions and accepted choices, including when inputs or a mandatory method are unavailable.",
  required: ["fileRequests"],
  properties: {
    deliveryChangeQuote: { type: "string", minLength: 1, maxLength: 500,
      description: "Exact current user clause replacing or removing previously requested files, if any." },
    fileRequests: {
      ...inventory,
      minItems: 0,
      description: "List each requested or accepted file, including changes to existing files. Use [] for conversation alone. Exclude inputs, helper files and optional outputs.",
      items: { ...inventory.items, required: ["purpose", "format"], properties: resolverFileFields },
    },
    conversationOutputs: { type: "array", minItems: 0, maxItems: inventory.maxItems, items: fields.purpose,
      description: "Purposes of explicitly requested independent chat outputs. Use for separate answers alongside files or multiple independently assessable answers. Omit for an ordinary chat answer." },
    operation: { type: "string", enum: contract.operation.enum.filter(value => value !== "create_artifact" && value !== "transform_artifact"),
      description: "Optional independent work category. File operations are derived from the requested file actions." },
  },
} as const;
