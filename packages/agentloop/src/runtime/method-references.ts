export const instructionQuote = { type: "string", minLength: 1, maxLength: 500,
  description: "Exact user clause choosing this method by name, excluding the output specification." } as const;

export const RESOLVER_METHODS_SCHEMA = {
  type: "array", maxItems: 32, default: [],
  description: "Default []: Planner chooses the means. Output formats belong only in deliverables, including formats matching catalog names. List a method only when the user requires that specific Skill, service or tool even when absent from the catalog.",
  items: {
    type: "object", additionalProperties: false, required: ["kind", "reference"],
    properties: {
      instructionQuote,
      kind: { type: "string", enum: ["skill", "tool_source", "tool"],
        description: "Use the user's category regardless of the catalog. A named MCP server or service is tool_source, a specific operation is tool, and a Skill workflow is skill." },
      reference: { type: "string", minLength: 1, maxLength: 200,
        description: "Exact name from the user's instruction or a retained requirement of the selected prior goal." },
    },
  },
} as const;

export const METHOD_ROLE_CONFLICT = "METHOD_ROLE_CONFLICT";
const method = RESOLVER_METHODS_SCHEMA.items;
/** A second decision is needed only when the same name was assigned both roles. */
export const METHOD_CONFIRMATION_SCHEMA = {
  ...method, required: [...method.required, "instructionQuote"],
} as const;
