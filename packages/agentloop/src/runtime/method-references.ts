export const instructionQuote = { type: "string", minLength: 1, maxLength: 500,
  description: "Exact user clause choosing this method by name, excluding the output specification." } as const;

export const RESOLVER_METHODS_SCHEMA = {
  type: "array", maxItems: 32, default: [],
  description: "Omit or use [] for a requested outcome, function or output format. Planner chooses matching methods. Record only methods the user explicitly requires by name, even when absent from the catalog.",
  items: {
    type: "object", additionalProperties: false, required: ["kind", "reference"],
    properties: {
      instructionQuote,
      kind: { type: "string", enum: ["skill", "tool_source", "tool"],
        description: "Use the user's category regardless of the catalog. A named MCP server or service is tool_source, a specific operation is tool, and a Skill workflow is skill." },
      reference: { type: "string", minLength: 1, maxLength: 200,
        description: "Copy the literal name from the current or resumed user request, accepted answer or retained requirement of the selected goal. A catalog match supplies no user wording." },
    },
  },
} as const;

export const UNGROUNDED_METHOD = "UNGROUNDED_METHOD";
export const METHOD_ROLE_CONFLICT = "METHOD_ROLE_CONFLICT";
export function isMethodDiagnostic({ code }: { code: string }) {
  return code === METHOD_ROLE_CONFLICT || code === UNGROUNDED_METHOD;
}
const method = RESOLVER_METHODS_SCHEMA.items;
/** A second decision is needed only when the same name was assigned both roles. */
export const METHOD_CONFIRMATION_SCHEMA = {
  ...method, required: [...method.required, "instructionQuote"],
} as const;
